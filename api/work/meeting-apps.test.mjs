// Meeting apps: pasted links, the OAuth state, each provider's API calls (fetch faked) and the routes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkState, cleanMeetingLink, jitsiRoom, oauthState, PROVIDERS, registerMeetingAppRoutes } from './meeting-apps.mjs';

const MEETING = { meetingId: 'm-1', title: 'Weekly review', startsAt: '2026-12-10T15:00:00.000Z', durationMin: 45, timeZone: 'Asia/Dhaka', lyrsoftUrl: 'https://lyrsoft.com/app/#/meet/m-1' };

// A fetch that answers from `routes` (["METHOD url-prefix", body]) and records each request.
function fakeFetch(routes) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    calls.push({ method, url, init });
    const hit = routes.find(([key]) => { const [m, prefix] = key.split(' '); return m === method && url.startsWith(prefix); });
    if (!hit) return { ok: false, status: 404, json: async () => ({ error: { message: `no fake for ${method} ${url}` } }) };
    const [, body, status = 200] = hit;
    return { ok: status < 400, status, json: async () => body };
  };
  return { fetch, calls };
}

test('pasted links: https only, labelled by app', () => {
  assert.deepEqual(cleanMeetingLink('https://us02web.zoom.us/j/123?pwd=x'), { url: 'https://us02web.zoom.us/j/123?pwd=x', label: 'Zoom' });
  assert.equal(cleanMeetingLink('https://meet.google.com/abc-defg-hij').label, 'Google Meet');
  assert.equal(cleanMeetingLink('https://teams.microsoft.com/l/meetup-join/x').label, 'Microsoft Teams');
  assert.equal(cleanMeetingLink('https://acme.webex.com/meet/bob').label, 'Webex');
  assert.equal(cleanMeetingLink('https://rooms.example.org/standup').label, 'rooms.example.org');
  for (const bad of ['http://zoom.us/j/1', 'javascript:alert(1)', 'https://user:pw@zoom.us/j/1', 'zoom.us/j/1', '']) assert.throws(() => cleanMeetingLink(bad), /https/);
  assert.match(jitsiRoom(), /^https:\/\/meet\.jit\.si\/Lyrsoft-[0-9a-f]{18}$/);
});

test('OAuth state belongs to one person and app, and expires', () => {
  const state = oauthState('s3cret', 'zoom', 'a@x.com', 0);
  assert.ok(checkState('s3cret', state, 'zoom', 'a@x.com', 1000));
  assert.ok(!checkState('s3cret', state, 'google', 'a@x.com', 1000));
  assert.ok(!checkState('s3cret', state, 'zoom', 'b@x.com', 1000));
  assert.ok(!checkState('other', state, 'zoom', 'a@x.com', 1000));
  assert.ok(!checkState('s3cret', state, 'zoom', 'a@x.com', 901_000));
  assert.ok(!checkState('s3cret', `${state}x`, 'zoom', 'a@x.com', 1000));
});

test('Google Meet: a Calendar event with a Meet link, then deleted on cancel', async () => {
  const { fetch, calls } = fakeFetch([['POST https://www.googleapis.com/calendar/v3/calendars/primary/events', { id: 'ev1', hangoutLink: 'https://meet.google.com/abc-defg-hij' }], ['DELETE https://www.googleapis.com/', {}, 204]]);
  assert.deepEqual(await PROVIDERS.google.create(fetch, 'tok', MEETING), { url: 'https://meet.google.com/abc-defg-hij', id: 'ev1' });
  const body = JSON.parse(calls[0].init.body);
  assert.match(calls[0].url, /conferenceDataVersion=1/);
  assert.equal(body.conferenceData.createRequest.conferenceSolutionKey.type, 'hangoutsMeet');
  assert.equal(body.end.dateTime, '2026-12-10T15:45:00.000Z');
  assert.equal(calls[0].init.headers.authorization, 'Bearer tok');
  await PROVIDERS.google.remove(fetch, 'tok', 'ev1');
  assert.match(calls[1].url, /events\/ev1\?sendUpdates=none$/);
  const url = new URL(PROVIDERS.google.authorizeUrl({ clientId: 'cid' }, 'https://lyrsoft.com/app/', 'st'));
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.match(url.searchParams.get('scope'), /calendar\.events/);
});

test('Zoom: Basic-auth token exchange, rotated refresh tokens, scheduled meetings', async () => {
  const { fetch, calls } = fakeFetch([
    ['POST https://zoom.us/oauth/token', { access_token: 'at', refresh_token: 'rt2' }],
    ['GET https://api.zoom.us/v2/users/me', { email: 'host@x.com' }],
    ['POST https://api.zoom.us/v2/users/me/meetings', { id: 8812345, join_url: 'https://zoom.us/j/8812345' }],
  ]);
  const c = { clientId: 'cid', clientSecret: 'sec' };
  assert.deepEqual(await PROVIDERS.zoom.exchange(fetch, c, 'code1', 'https://lyrsoft.com/app/'), { refreshToken: 'rt2', accessToken: 'at', account: 'host@x.com' });
  assert.equal(calls[0].init.headers.authorization, `Basic ${Buffer.from('cid:sec').toString('base64')}`);
  assert.deepEqual(await PROVIDERS.zoom.refresh(fetch, c, 'rt1'), { accessToken: 'at', refreshToken: 'rt2' });
  assert.deepEqual(await PROVIDERS.zoom.create(fetch, 'at', MEETING), { url: 'https://zoom.us/j/8812345', id: '8812345' });
  const body = JSON.parse(calls.at(-1).init.body);
  assert.deepEqual([body.type, body.start_time, body.duration, body.timezone], [2, '2026-12-10T15:00:00Z', 45, 'Asia/Dhaka']);
});

test('Teams: an online meeting through Microsoft Graph', async () => {
  const { fetch, calls } = fakeFetch([['POST https://graph.microsoft.com/v1.0/me/onlineMeetings', { id: 'om1', joinWebUrl: 'https://teams.microsoft.com/l/meetup-join/x' }]]);
  assert.deepEqual(await PROVIDERS.teams.create(fetch, 'at', MEETING), { url: 'https://teams.microsoft.com/l/meetup-join/x', id: 'om1' });
  assert.equal(JSON.parse(calls[0].init.body).endDateTime, '2026-12-10T15:45:00.000Z');
});

test('provider errors come back readable', async () => {
  const { fetch } = fakeFetch([['POST https://api.zoom.us/v2/users/me/meetings', { message: 'Invalid access token.' }, 401]]);
  await assert.rejects(PROVIDERS.zoom.create(fetch, 'bad', MEETING), /Zoom: Invalid access token/);
});

// ---------------------------------------------------------------- routes

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
function setup(fetch) {
  const rows = new Map();
  const handlers = [];
  const db = {
    get: async (PK, SK) => structuredClone(rows.get(`${PK}|${SK}`)),
    put: async (item) => { rows.set(`${item.PK}|${item.SK}`, structuredClone(item)); },
    del: async (PK, SK) => { rows.delete(`${PK}|${SK}`); },
  };
  const route = (method, pattern, fn) => handlers.push({ method, re: new RegExp(`^${pattern.replace(/\{(\w+)\}/g, '(?<$1>[^/]+)')}$`), fn });
  const apps = registerMeetingAppRoutes(route, { db, HttpError, getAppSecret: async () => 'app-secret', siteUrl: 'https://lyrsoft.com', now: () => '2026-12-04T00:00:00Z', fetch });
  const call = async (me, method, path, body = {}) => {
    for (const h of handlers) {
      const m = h.method === method && path.match(h.re);
      if (m) return h.fn(me, { ...m.groups }, body);
    }
    throw new Error(`no route ${method} ${path}`);
  };
  return { rows, apps, call };
}
const boss = { email: 'boss@lyrsoft.com', globalRole: 'superadmin' };
const user = { email: 'a@x.com', globalRole: 'user' };

test('routes: off until the super admin sets an app up; then connect, schedule and cancel on it', async () => {
  const { fetch, calls } = fakeFetch([
    ['POST https://zoom.us/oauth/token', { access_token: 'at', refresh_token: 'rt-new' }],
    ['GET https://api.zoom.us/v2/users/me', { email: 'a@zoom.example' }],
    ['POST https://api.zoom.us/v2/users/me/meetings', { id: 99, join_url: 'https://zoom.us/j/99' }],
    ['DELETE https://api.zoom.us/v2/meetings/99', {}, 204],
  ]);
  const { rows, apps, call } = setup(fetch);
  let list = (await call(user, 'GET', '/meeting-apps')).apps;
  assert.deepEqual(list.filter((a) => a.ready).map((a) => a.id), ['lyrsoft', 'jitsi', 'link']);
  await assert.rejects(call(user, 'POST', '/meeting-apps/zoom/connect'), /isn’t switched on/);
  await assert.rejects(call(user, 'PATCH', '/admin/meeting-apps/zoom', { clientId: 'x' }), (e) => e.status === 403);

  await call(boss, 'PATCH', '/admin/meeting-apps/zoom', { clientId: 'cid', clientSecret: 'zoom-secret' });
  assert.ok(!JSON.stringify([...rows.values()]).includes('zoom-secret')); // stored sealed
  const setupView = await call(boss, 'GET', '/admin/meeting-apps');
  assert.equal(setupView.redirectUri, 'https://lyrsoft.com/app/');
  assert.deepEqual(setupView.apps.find((a) => a.id === 'zoom'), { ...setupView.apps.find((a) => a.id === 'zoom'), clientId: 'cid', hasSecret: true });
  // Saving the ID again with a blank secret keeps the secret.
  assert.equal((await call(boss, 'PATCH', '/admin/meeting-apps/zoom', { clientId: 'cid', clientSecret: '' })).ready, true);

  const { url } = await call(user, 'POST', '/meeting-apps/zoom/connect');
  const state = new URL(url).searchParams.get('state');
  await assert.rejects(call({ ...user, email: 'b@x.com' }, 'POST', '/meeting-apps/zoom/callback', { code: 'c', state }), /expired or was for another account/);
  assert.deepEqual(await call(user, 'POST', '/meeting-apps/zoom/callback', { code: 'c', state }), { app: 'zoom', connected: true, account: 'a@zoom.example' });
  list = (await call(user, 'GET', '/meeting-apps')).apps;
  assert.deepEqual(list.find((a) => a.id === 'zoom'), { id: 'zoom', name: 'Zoom', icon: '🟦', oauth: true, ready: true, connected: true, account: 'a@zoom.example' });

  const external = await apps.create(user, { app: 'zoom' }, { ...MEETING, hostEmail: user.email });
  assert.deepEqual(external, { app: 'zoom', url: 'https://zoom.us/j/99', id: '99', label: 'Zoom' });
  await apps.remove({ hostEmail: user.email, external });
  assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/meetings/99')));

  // Jitsi and pasted links need nothing; Lyrsoft calls stay null (Chime).
  assert.equal(await apps.create(user, { app: 'lyrsoft' }, MEETING), null);
  assert.equal((await apps.create(user, { app: 'jitsi' }, MEETING)).label, 'Jitsi Meet');
  assert.equal((await apps.create(user, { app: 'link', link: 'https://acme.webex.com/meet/x' }, MEETING)).label, 'Webex');
  await assert.rejects(apps.create(user, { app: 'link', link: 'http://x.com' }, MEETING), (e) => e.status === 400);
  // Google isn't set up, and Teams isn't connected.
  await assert.rejects(apps.create(user, { app: 'google' }, MEETING), /isn’t switched on/);

  await call(user, 'DELETE', '/meeting-apps/zoom');
  await assert.rejects(apps.create(user, { app: 'zoom' }, MEETING), /Connect your Zoom account first/);
});
