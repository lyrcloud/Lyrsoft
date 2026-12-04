// Meeting apps: a Lyrsoft meeting can happen on Lyrsoft's own video calls (Amazon Chime, collab.mjs) or on
// another app. Mounted on the work API (index.mjs); collab.mjs calls create()/remove() when a meeting is
// scheduled or cancelled.
//
//   lyrsoft  Lyrsoft video call (the default; nothing here)
//   google   Google Meet: an event with a Meet link on the host's Google Calendar (Calendar API v3)
//   zoom     Zoom: a scheduled meeting on the host's Zoom account (Zoom API v2)
//   teams    Microsoft Teams: an online meeting on the host's work or school account (Microsoft Graph)
//   jitsi    Jitsi Meet: a free room on meet.jit.si, no account or keys needed
//   link     any other app (Webex, Whereby, GoTo, …) or an existing Zoom/Meet/Teams link: the host pastes it
//
// Google, Zoom and Teams need Lyrsoft registered as an OAuth app with each of them. The super admin pastes
// each app's client ID and secret in Admin console → Meeting apps (stored here sealed with the app secret);
// until then those three stay hidden and people can still paste a link or use Jitsi. Each person then
// connects their own account once (OAuth, redirect URI <site>/app/); their refresh token is stored sealed.
//
//   GET    /meeting-apps                         which apps are on, and which this person connected
//   POST   /meeting-apps/{app}/connect           → { url } the provider's sign-in page
//   POST   /meeting-apps/{app}/callback          { code, state } finishes connecting (the app posts it back)
//   DELETE /meeting-apps/{app}                   disconnect
//   GET    /admin/meeting-apps                   (super admin) the OAuth apps' settings and redirect URI
//   PATCH  /admin/meeting-apps/{app}             (super admin) { clientId, clientSecret? }
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { seal, unseal } from './growth-model.mjs';

export const MEETING_APPS = {
  lyrsoft: { name: 'Lyrsoft video call', icon: '📹' },
  google: { name: 'Google Meet', icon: '🟩', oauth: true, console: 'https://console.cloud.google.com/apis/credentials', setup: 'Google Cloud → APIs & Services: enable the Google Calendar API, add the scope …/auth/calendar.events to the OAuth consent screen, and create an OAuth client (Web application) with this redirect URI.' },
  zoom: { name: 'Zoom', icon: '🟦', oauth: true, console: 'https://marketplace.zoom.us/develop/create', setup: 'Zoom App Marketplace → Develop → Build app → General app (user-managed). Add this redirect URI and the scopes meeting:write:meeting, meeting:delete:meeting and user:read:user.' },
  teams: { name: 'Microsoft Teams', icon: '🟪', oauth: true, console: 'https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade', setup: 'Microsoft Entra → App registrations → New: accounts in any organizational directory, Web redirect URI as below. API permissions (delegated): OnlineMeetings.ReadWrite, User.Read, offline_access. Then add a client secret. Teams meetings need a work or school account.' },
  jitsi: { name: 'Jitsi Meet', icon: '🟧' },
  link: { name: 'Another app (paste a link)', icon: '🔗' },
};
export const OAUTH_APPS = Object.keys(MEETING_APPS).filter((id) => MEETING_APPS[id].oauth);

// Known meeting hosts, so a pasted link is labelled with its app.
const LINK_HOSTS = [
  [/(^|\.)zoom\.us$|(^|\.)zoomgov\.com$/, 'Zoom'],
  [/^meet\.google\.com$/, 'Google Meet'],
  [/^teams\.microsoft\.com$|^teams\.live\.com$/, 'Microsoft Teams'],
  [/(^|\.)webex\.com$/, 'Webex'],
  [/(^|\.)whereby\.com$/, 'Whereby'],
  [/(^|\.)gotomeeting\.com$|(^|\.)goto\.com$/, 'GoTo Meeting'],
  [/^meet\.jit\.si$|(^|\.)8x8\.vc$/, 'Jitsi Meet'],
  [/(^|\.)skype\.com$/, 'Skype'],
  [/(^|\.)bluejeans\.com$/, 'BlueJeans'],
  [/(^|\.)chime\.aws$/, 'Amazon Chime'],
  [/(^|\.)discord\.(gg|com)$/, 'Discord'],
  [/(^|\.)slack\.com$/, 'Slack huddle'],
];

// A pasted meeting link: https only, no credentials, at most 500 characters. Returns { url, label }.
export function cleanMeetingLink(input) {
  const text = String(input || '').trim();
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error('Paste the meeting’s full link, starting with https://');
  }
  if (url.protocol !== 'https:' || url.username || url.password || !url.hostname.includes('.') || text.length > 500) {
    throw new Error('Paste the meeting’s full link, starting with https://');
  }
  const host = url.hostname.toLowerCase();
  const label = LINK_HOSTS.find(([re]) => re.test(host))?.[1] || host.replace(/^www\./, '');
  return { url: url.toString(), label };
}

export const jitsiRoom = (random = randomBytes(9).toString('hex')) => `https://meet.jit.si/Lyrsoft-${random}`;

// ---------------------------------------------------------------- OAuth state

// state = <app>.<email b64url>.<expiry>.<mac>: binds the sign-in to this person and app for 15 minutes.
const macOf = (secret, text) => createHmac('sha256', `lyrsoft-meeting-apps:${secret}`).update(text).digest('base64url');
export function oauthState(secret, app, email, now = Date.now()) {
  const body = `${app}.${Buffer.from(email).toString('base64url')}.${Math.floor(now / 1000) + 900}`;
  return `${body}.${macOf(secret, body)}`;
}
export function checkState(secret, state, app, email, now = Date.now()) {
  const parts = String(state || '').split('.');
  if (parts.length !== 4) return false;
  const body = parts.slice(0, 3).join('.');
  const want = Buffer.from(macOf(secret, body));
  const got = Buffer.from(parts[3]);
  return want.length === got.length && timingSafeEqual(want, got)
    && parts[0] === app && Buffer.from(parts[1], 'base64url').toString() === email && Number(parts[2]) * 1000 > now;
}

// ---------------------------------------------------------------- providers

export class MeetingAppError extends Error {}

async function call(fetch, url, init, what) {
  let res;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(15000) });
  } catch (error) {
    throw new MeetingAppError(`${what} didn’t answer (${error.name === 'TimeoutError' ? 'timed out' : error.message}).`);
  }
  if (res.status === 204) return {};
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = body.error_description || body.error?.message || body.message || (typeof body.error === 'string' ? body.error : '') || `HTTP ${res.status}`;
    throw new MeetingAppError(`${what}: ${message}`, { cause: res.status });
  }
  return body;
}
const form = (data) => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(data).toString() });
const bearer = (token, init = {}) => ({ ...init, headers: { authorization: `Bearer ${token}`, ...(init.body ? { 'content-type': 'application/json' } : {}), ...init.headers } });
const endOf = (m) => new Date(Date.parse(m.startsAt) + m.durationMin * 60_000).toISOString();

export const PROVIDERS = {
  google: {
    authorizeUrl: (c, redirectUri, state) => `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
      client_id: c.clientId, redirect_uri: redirectUri, response_type: 'code', state, access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true',
      scope: 'openid email https://www.googleapis.com/auth/calendar.events',
    })}`,
    async exchange(fetch, c, code, redirectUri) {
      const t = await call(fetch, 'https://oauth2.googleapis.com/token', form({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: c.clientId, client_secret: c.clientSecret }), 'Google');
      const who = await call(fetch, 'https://openidconnect.googleapis.com/v1/userinfo', bearer(t.access_token), 'Google');
      return { refreshToken: t.refresh_token, accessToken: t.access_token, account: who.email || '' };
    },
    async refresh(fetch, c, refreshToken) {
      const t = await call(fetch, 'https://oauth2.googleapis.com/token', form({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: c.clientId, client_secret: c.clientSecret }), 'Google');
      return { accessToken: t.access_token, refreshToken: t.refresh_token || refreshToken };
    },
    async create(fetch, token, m) {
      const event = await call(fetch, 'https://www.googleapis.com/calendar/v3/calendars/primary/events?conferenceDataVersion=1&sendUpdates=none', bearer(token, {
        method: 'POST',
        body: JSON.stringify({
          summary: m.title,
          description: `Scheduled in Lyrsoft: ${m.lyrsoftUrl}`,
          start: { dateTime: m.startsAt, timeZone: m.timeZone },
          end: { dateTime: endOf(m), timeZone: m.timeZone },
          conferenceData: { createRequest: { requestId: m.meetingId, conferenceSolutionKey: { type: 'hangoutsMeet' } } },
        }),
      }), 'Google Calendar');
      const url = event.hangoutLink || event.conferenceData?.entryPoints?.find((e) => e.entryPointType === 'video')?.uri;
      if (!url) throw new MeetingAppError('Google Calendar made the event but no Meet link (is Google Meet on for this account?).');
      return { url, id: event.id };
    },
    remove: (fetch, token, id) => call(fetch, `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(id)}?sendUpdates=none`, bearer(token, { method: 'DELETE' }), 'Google Calendar'),
  },

  zoom: {
    authorizeUrl: (c, redirectUri, state) => `https://zoom.us/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: c.clientId, redirect_uri: redirectUri, state })}`,
    async exchange(fetch, c, code, redirectUri) {
      const t = await call(fetch, 'https://zoom.us/oauth/token', zoomTokenRequest(c, { grant_type: 'authorization_code', code, redirect_uri: redirectUri }), 'Zoom');
      const who = await call(fetch, 'https://api.zoom.us/v2/users/me', bearer(t.access_token), 'Zoom');
      return { refreshToken: t.refresh_token, accessToken: t.access_token, account: who.email || '' };
    },
    // Zoom replaces the refresh token every time it's used.
    async refresh(fetch, c, refreshToken) {
      const t = await call(fetch, 'https://zoom.us/oauth/token', zoomTokenRequest(c, { grant_type: 'refresh_token', refresh_token: refreshToken }), 'Zoom');
      return { accessToken: t.access_token, refreshToken: t.refresh_token || refreshToken };
    },
    async create(fetch, token, m) {
      const meeting = await call(fetch, 'https://api.zoom.us/v2/users/me/meetings', bearer(token, {
        method: 'POST',
        body: JSON.stringify({ topic: m.title, type: 2, start_time: m.startsAt.replace(/\.\d{3}Z$/, 'Z'), duration: m.durationMin, timezone: m.timeZone, agenda: `Scheduled in Lyrsoft: ${m.lyrsoftUrl}`, settings: { join_before_host: true, waiting_room: false } }),
      }), 'Zoom');
      return { url: meeting.join_url, id: String(meeting.id) };
    },
    remove: (fetch, token, id) => call(fetch, `https://api.zoom.us/v2/meetings/${encodeURIComponent(id)}`, bearer(token, { method: 'DELETE' }), 'Zoom'),
  },

  teams: {
    authorizeUrl: (c, redirectUri, state) => `https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize?${new URLSearchParams({
      client_id: c.clientId, response_type: 'code', redirect_uri: redirectUri, response_mode: 'query', state, scope: 'offline_access User.Read OnlineMeetings.ReadWrite',
    })}`,
    async exchange(fetch, c, code, redirectUri) {
      const t = await call(fetch, 'https://login.microsoftonline.com/organizations/oauth2/v2.0/token', form({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: c.clientId, client_secret: c.clientSecret, scope: 'offline_access User.Read OnlineMeetings.ReadWrite' }), 'Microsoft');
      const who = await call(fetch, 'https://graph.microsoft.com/v1.0/me', bearer(t.access_token), 'Microsoft');
      return { refreshToken: t.refresh_token, accessToken: t.access_token, account: who.mail || who.userPrincipalName || '' };
    },
    async refresh(fetch, c, refreshToken) {
      const t = await call(fetch, 'https://login.microsoftonline.com/organizations/oauth2/v2.0/token', form({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: c.clientId, client_secret: c.clientSecret, scope: 'offline_access User.Read OnlineMeetings.ReadWrite' }), 'Microsoft');
      return { accessToken: t.access_token, refreshToken: t.refresh_token || refreshToken };
    },
    async create(fetch, token, m) {
      const meeting = await call(fetch, 'https://graph.microsoft.com/v1.0/me/onlineMeetings', bearer(token, {
        method: 'POST',
        body: JSON.stringify({ subject: m.title, startDateTime: m.startsAt, endDateTime: endOf(m) }),
      }), 'Microsoft Teams');
      return { url: meeting.joinWebUrl || meeting.joinUrl, id: meeting.id };
    },
    remove: (fetch, token, id) => call(fetch, `https://graph.microsoft.com/v1.0/me/onlineMeetings/${encodeURIComponent(id)}`, bearer(token, { method: 'DELETE' }), 'Microsoft Teams'),
  },
};

function zoomTokenRequest(c, data) {
  const request = form(data);
  request.headers.authorization = `Basic ${Buffer.from(`${c.clientId}:${c.clientSecret}`).toString('base64')}`;
  return request;
}

// ---------------------------------------------------------------- routes

const CONFIG_KEY = ['SETTINGS', 'MEETING_APPS'];
const connectionKey = (email, app) => [`MEETAPP#${email}`, app];

export function registerMeetingAppRoutes(route, { db, HttpError, getAppSecret, siteUrl, now, fetch = globalThis.fetch }) {
  const { get, put, del } = db;
  const redirectUri = `${siteUrl}/app/`;
  const bad = (message) => new HttpError(400, message);

  // { google: { clientId, clientSecret }, … } for the apps the super admin set up.
  async function appConfig() {
    const row = await get(...CONFIG_KEY);
    if (!row?.sealed) return {};
    return unseal(await getAppSecret(), row.sealed);
  }
  const ready = (config, app) => Boolean(config[app]?.clientId && config[app]?.clientSecret);

  async function connection(email, app) {
    const row = await get(...connectionKey(email, app));
    return row ? { ...row, secrets: unseal(await getAppSecret(), row.sealed) } : null;
  }

  // A fresh access token for this person's account on `app`, saving a rotated refresh token.
  async function accessToken(email, app) {
    const config = await appConfig();
    if (!ready(config, app)) throw bad(`${MEETING_APPS[app].name} isn’t switched on for Lyrsoft yet.`);
    const conn = await connection(email, app);
    if (!conn) throw bad(`Connect your ${MEETING_APPS[app].name} account first (Meetings → Meeting apps).`);
    let tokens;
    try {
      tokens = await PROVIDERS[app].refresh(fetch, config[app], conn.secrets.refreshToken);
    } catch (error) {
      throw bad(`${error.message}. Connect ${MEETING_APPS[app].name} again (Meetings → Meeting apps).`);
    }
    if (tokens.refreshToken !== conn.secrets.refreshToken) {
      await put({ PK: conn.PK, SK: conn.SK, account: conn.account, connectedAt: conn.connectedAt, sealed: seal(await getAppSecret(), { refreshToken: tokens.refreshToken }) });
    }
    return tokens.accessToken;
  }

  route('GET', '/meeting-apps', async (me) => {
    const config = await appConfig();
    const apps = await Promise.all(Object.entries(MEETING_APPS).map(async ([id, app]) => {
      const out = { id, name: app.name, icon: app.icon, oauth: Boolean(app.oauth), ready: !app.oauth || ready(config, id) };
      if (app.oauth) {
        const row = await get(...connectionKey(me.email, id));
        Object.assign(out, { connected: Boolean(row), account: row?.account || '' });
      }
      return out;
    }));
    return { apps };
  });

  route('POST', '/meeting-apps/{app}/connect', async (me, { app }) => {
    if (!OAUTH_APPS.includes(app)) throw new HttpError(404, 'Unknown meeting app.');
    const config = await appConfig();
    if (!ready(config, app)) throw bad(`${MEETING_APPS[app].name} isn’t switched on for Lyrsoft yet.`);
    return { url: PROVIDERS[app].authorizeUrl(config[app], redirectUri, oauthState(await getAppSecret(), app, me.email)) };
  });

  route('POST', '/meeting-apps/{app}/callback', async (me, { app }, body) => {
    if (!OAUTH_APPS.includes(app)) throw new HttpError(404, 'Unknown meeting app.');
    const secret = await getAppSecret();
    if (!checkState(secret, body.state, app, me.email)) throw bad('That sign-in link expired or was for another account. Connect again.');
    if (!body.code) throw bad(`${MEETING_APPS[app].name} didn’t finish connecting.`);
    const config = await appConfig();
    if (!ready(config, app)) throw bad(`${MEETING_APPS[app].name} isn’t switched on for Lyrsoft yet.`);
    let got;
    try {
      got = await PROVIDERS[app].exchange(fetch, config[app], String(body.code), redirectUri);
    } catch (error) {
      throw bad(error.message);
    }
    if (!got.refreshToken) throw bad(`${MEETING_APPS[app].name} didn’t allow offline access. Connect again and accept every permission.`);
    const [PK, SK] = connectionKey(me.email, app);
    await put({ PK, SK, account: got.account, connectedAt: now(), sealed: seal(secret, { refreshToken: got.refreshToken }) });
    return { app, connected: true, account: got.account };
  });

  route('DELETE', '/meeting-apps/{app}', async (me, { app }) => {
    if (!OAUTH_APPS.includes(app)) throw new HttpError(404, 'Unknown meeting app.');
    await del(...connectionKey(me.email, app));
    return { app, connected: false };
  });

  route('GET', '/admin/meeting-apps', async (me) => {
    if (me.globalRole !== 'superadmin') throw new HttpError(403, 'Only the super admin can set up meeting apps.');
    const config = await appConfig();
    return {
      redirectUri,
      apps: OAUTH_APPS.map((id) => ({ id, name: MEETING_APPS[id].name, setup: MEETING_APPS[id].setup, console: MEETING_APPS[id].console, clientId: config[id]?.clientId || '', hasSecret: Boolean(config[id]?.clientSecret) })),
    };
  });

  route('PATCH', '/admin/meeting-apps/{app}', async (me, { app }, body) => {
    if (me.globalRole !== 'superadmin') throw new HttpError(403, 'Only the super admin can set up meeting apps.');
    if (!OAUTH_APPS.includes(app)) throw new HttpError(404, 'Unknown meeting app.');
    const clientId = String(body.clientId || '').trim();
    const clientSecret = String(body.clientSecret || '').trim();
    if (clientId.length > 300 || clientSecret.length > 500 || /\s/.test(clientId + clientSecret)) throw bad('That doesn’t look like a client ID and secret.');
    const config = await appConfig();
    if (clientId) config[app] = { clientId, clientSecret: clientSecret || config[app]?.clientSecret || '' };
    else delete config[app]; // a blank client ID switches the app off
    await put({ PK: CONFIG_KEY[0], SK: CONFIG_KEY[1], sealed: seal(await getAppSecret(), config), updatedAt: now(), updatedBy: me.email });
    return { app, ready: ready(config, app) };
  });

  // For collab.mjs: where a new meeting happens. Returns { app, url, label, id? } or null for a Lyrsoft call.
  async function create(me, body, meeting) {
    const app = body.app || 'lyrsoft';
    if (!MEETING_APPS[app]) throw bad('Pick where the meeting happens.');
    if (app === 'lyrsoft') return null;
    if (app === 'jitsi') return { app, url: jitsiRoom(), label: 'Jitsi Meet' };
    if (app === 'link') {
      try {
        return { app, ...cleanMeetingLink(body.link) };
      } catch (error) {
        throw bad(error.message);
      }
    }
    const token = await accessToken(me.email, app);
    try {
      const made = await PROVIDERS[app].create(fetch, token, { ...meeting, lyrsoftUrl: `${siteUrl}/app/#/meet/${meeting.meetingId}` });
      return { app, url: made.url, id: made.id, label: MEETING_APPS[app].name };
    } catch (error) {
      throw new HttpError(502, error.message);
    }
  }

  // Cancels the meeting on its app too (best effort: the host may have disconnected the account).
  async function remove(meeting) {
    const ext = meeting.external;
    if (!ext?.id || !PROVIDERS[ext.app]) return;
    try {
      await PROVIDERS[ext.app].remove(fetch, await accessToken(meeting.hostEmail, ext.app), ext.id);
    } catch (error) {
      console.warn('Meeting app cancel failed', ext.app, error.message);
    }
  }

  return { create, remove };
}
