// Lyrsoft Work meetings, plugged into app.js like mail.js:
//   #/meetings     upcoming and recent meetings, scheduling (with email invitations), instant calls,
//                  and a screen recorder
//   #/meet/<id>    the meeting's lobby; joining opens the call room
//
// Calls run on Amazon Chime SDK (lyrsoft/chime-sdk.js, loaded only when someone joins). The call room
// lives in its own element on <body>, outside the app's re-rendered area, so navigating or re-rendering
// never cuts the call. The call's chat panel is the meeting's conversation (the same one as in
// Messages), drawn by chat.js's ConversationView. Recording uses the browser's screen capture and MediaRecorder: it records the
// screen, window or tab you pick, with your microphone and the call's audio, and saves a .webm file
// on your device. Nothing is uploaded.
import { attachInviteeField, inviteeField, pickPeople } from './people.js';
import { icon, ripples } from './icons.js';

// Lyr Chat (lyrchat.js) uses the same call room: `onCallChange(info | null)` hears when people join or
// the call ends, and `callRoute: false` keeps the address as it is while in a call.
export function createMeetings({ api, esc, toast, render, go, initial, formatDateTime, getMe, dialog, chat, onCallChange = () => {}, callRoute = true }) {
  ripples();
  const meet = { list: null, lobby: null, scheduling: false };
  let call = null; // the active call (see joinCall)
  let recorder = null; // the active recording (see startRecording)

  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const endsAt = (m) => new Date(m.startsAt).getTime() + m.durationMin * 60_000;
  const whenText = (m) =>
    `${new Date(m.startsAt).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} · ${m.durationMin} min`;
  const nameOf = (email, names = {}) => names[email] || email;
  const canRecord = () => Boolean(navigator.mediaDevices?.getDisplayMedia && window.MediaRecorder);
  const copy = async (text, message) => {
    try {
      await navigator.clipboard.writeText(text);
      toast(message);
    } catch {
      window.prompt('Copy this link:', text);
    }
  };

  // Meeting apps (api/work/meeting-apps.mjs): where a meeting happens, and the accounts connected to them.
  async function loadApps() {
    meet.apps = (await api('GET', '/meeting-apps').catch(() => ({ apps: [] }))).apps;
    if (getMe()?.globalRole === 'superadmin') meet.appSetup = await api('GET', '/admin/meeting-apps').catch(() => null);
  }
  const appOf = (id) => meet.apps?.find((a) => a.id === id);

  // Back from Google, Zoom or Microsoft (redirect URI <site>/app/?code=…&state=<app>.…): finish connecting.
  async function finishConnect() {
    const params = new URLSearchParams(location.search);
    const state = params.get('state') || '';
    const app = state.split('.')[0];
    if (!['google', 'zoom', 'teams'].includes(app) || !(params.get('code') || params.get('error'))) return;
    history.replaceState(null, '', `${location.pathname}#/meetings`);
    if (params.get('error')) {
      toast(`Not connected: ${params.get('error_description') || params.get('error')}`);
      return;
    }
    try {
      const done = await api('POST', `/meeting-apps/${app}/callback`, { code: params.get('code'), state });
      toast(`Connected${done.account ? ` ${done.account}` : ''}. New meetings can use it now.`);
    } catch (error) {
      toast(error.message);
    }
    meet.apps = null;
  }

  async function load(route) {
    if (route.view === 'meetings') {
      meet.list = await api('GET', '/meetings');
      if (!meet.apps) await loadApps();
    }
    if (route.view === 'meet' && meet.lobby?.id !== route.meetingId) {
      // ?k= is a guest link's key: opening it adds the signed-in person to the meeting.
      meet.key = route.params.get('k') || null;
      meet.lobby = null;
      meet.lobby = (await api('GET', `/meetings/${encodeURIComponent(route.meetingId)}${meet.key ? `?k=${encodeURIComponent(meet.key)}` : ''}`)).meeting;
    }
  }

  const ready = (route) => (route.view === 'meetings' ? Boolean(meet.list) : route.view === 'meet' ? Boolean(meet.lobby) : true);

  // ---------------------------------------------------------------- meetings page

  function meetingRow(m) {
    const now = Date.now();
    const live = new Date(m.startsAt).getTime() - 10 * 60_000 <= now && now <= endsAt(m);
    const people = [m.hostEmail, ...m.invitees];
    return `
      <article class="panel meeting-row${m.cancelled ? ' cancelled' : ''}">
        <div class="meeting-date"><b>${new Date(m.startsAt).toLocaleDateString(undefined, { day: 'numeric' })}</b><span>${new Date(m.startsAt).toLocaleDateString(undefined, { month: 'short' })}</span></div>
        <div class="meeting-main">
          <h3>${esc(m.title)} ${m.cancelled ? '<span class="badge warn">Cancelled</span>' : live ? '<span class="badge ok">● Live now</span>' : ''}${m.externalUrl ? ` <span class="badge">${esc(m.externalLabel || 'Another app')}</span>` : ''}</h3>
          <p class="muted">${esc(whenText(m))} · Host ${esc(nameOf(m.hostEmail, m.names))}</p>
          <div class="meeting-people">${people.slice(0, 8).map((e) => `<span class="avatar small" title="${esc(nameOf(e, m.names))}">${initial(nameOf(e, m.names))}</span>`).join('')}${people.length > 8 ? `<span class="muted small">+${people.length - 8}</span>` : ''}<span class="muted small">${people.length} ${people.length === 1 ? 'person' : 'people'}</span></div>
        </div>
        <div class="meeting-actions">
          ${m.cancelled ? '' : m.externalUrl ? `<a class="btn small primary" href="${esc(m.externalUrl)}" target="_blank" rel="noopener">Join on ${esc(m.externalLabel || 'the app')} ↗</a>` : `<a class="btn small primary" href="#/meet/${encodeURIComponent(m.id)}">Join</a>`}
          ${m.cancelled ? '' : `<button class="btn small" data-click="meet-copy" data-url="${esc(m.externalUrl || m.guestUrl || m.joinUrl)}">🔗 Copy link</button>`}
          ${m.conv ? `<a class="btn small" href="#/chat/${encodeURIComponent(m.conv)}">💬 Chat</a>` : ''}
          ${m.canManage && !m.cancelled ? `<button class="btn small" data-click="meet-invite" data-id="${esc(m.id)}">+ Invite</button><button class="btn small ghost" data-click="meet-cancel" data-id="${esc(m.id)}">Cancel</button>` : ''}
          ${m.canDelete ? `<button class="btn small danger" data-click="meet-delete" data-id="${esc(m.id)}" title="Remove the meeting and its group chat for everyone">🗑 Delete</button>` : ''}
        </div>
      </article>`;
  }

  function scheduleForm() {
    const contacts = meet.list.contacts || [];
    const start = new Date(Date.now() + 60 * 60_000);
    start.setMinutes(start.getMinutes() < 30 ? 30 : 60, 0, 0);
    const local = new Date(start.getTime() - start.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
    return `
      <section class="panel">
        <div class="panel-head"><h2>Schedule a meeting</h2></div>
        <form class="meeting-form" data-form="meet-schedule">
          <label class="wide">Title<input name="title" required maxlength="120" placeholder="e.g. Weekly project review" /></label>
          <label>Date and time<input name="startsAt" type="datetime-local" required value="${local}" /></label>
          <label>Length<select name="durationMin">${[15, 30, 45, 60, 90, 120].map((n) => `<option value="${n}"${n === 30 ? ' selected' : ''}>${n} minutes</option>`).join('')}</select></label>
          <label class="wide">Where<select name="app" data-change="meet-app">${(meet.apps || [{ id: 'lyrsoft', name: 'Lyrsoft video call', ready: true }]).filter((a) => a.ready).map((a) => `<option value="${a.id}"${a.id === meet.app ? ' selected' : ''}>${esc(a.name)}${a.oauth && !a.connected ? ' (connect your account below first)' : a.oauth ? ` (${esc(a.account)})` : ''}</option>`).join('')}</select></label>
          <label class="wide" data-for-app="link"${meet.app === 'link' ? '' : ' hidden'}>Meeting link<input name="link" type="url" maxlength="500" placeholder="https://… (Webex, Whereby, an existing Zoom, Meet or Teams link)" /></label>
          <div class="wide invitee-label">
            <span>Invite people</span>
            ${inviteeField({ placeholder: contacts.length ? 'Type a name or email…' : 'Type an email address…' })}
            <div class="row"><button type="button" class="btn small" data-click="meet-browse"${contacts.length ? '' : ' hidden'}>👥 Choose from your people</button><span class="muted small">Suggestions appear as you type. Anyone with an email can be invited.</span></div>
          </div>
          <label class="check wide"><input type="checkbox" name="notify" checked /> Email the invitation with a Join link</label>
          <div class="row wide"><button class="btn primary" type="submit"${meet.scheduling ? ' disabled' : ''}>Schedule and invite</button><span class="muted small">Times are in your time zone (${esc(timeZone)}).</span></div>
        </form>
      </section>`;
  }

  function meetingsView() {
    const meetings = meet.list.meetings;
    const upcoming = meetings.filter((m) => !m.cancelled && endsAt(m) >= Date.now());
    const past = meetings.filter((m) => m.cancelled || endsAt(m) < Date.now()).reverse();
    return `
      <div class="page-head">
        <div><h1>Meetings</h1><p>Video calls with your team and clients: schedule, invite, join, share your screen and record.</p></div>
        <div class="page-actions">
          <button class="btn" data-click="meet-record"${canRecord() ? '' : ' disabled title="Screen recording needs Chrome, Edge or Firefox on a computer"'}>${recorder ? '■ Stop recording' : '⏺ Record screen'}</button>
          <button class="btn primary" data-click="meet-instant">📹 Start a call now</button>
        </div>
      </div>
      <div class="meetings-grid">
        <div>
          <h2 class="section-title">Upcoming</h2>
          ${upcoming.map(meetingRow).join('') || '<section class="panel empty"><p>No upcoming meetings. Schedule one, or start a call now.</p></section>'}
          ${past.length ? `<h2 class="section-title">Earlier</h2>${past.slice(0, 20).map(meetingRow).join('')}` : ''}
        </div>
        <div>${scheduleForm()}${appsPanel()}${setupPanel()}</div>
      </div>`;
  }

  // Accounts this person connected, for meetings on Google Meet, Zoom or Teams.
  function appsPanel() {
    const oauth = (meet.apps || []).filter((a) => a.oauth && a.ready);
    return `
      <section class="panel meeting-apps">
        <div class="panel-head"><h2>Meeting apps</h2></div>
        <p class="muted small">Hold a meeting on another app: Lyrsoft makes the meeting there and emails everyone its link. Jitsi Meet and pasted links work without an account.</p>
        ${oauth.length ? `<ul class="meeting-app-list">${oauth.map((a) => `<li><span aria-hidden="true">${a.icon}</span><span class="grow"><b>${esc(a.name)}</b>${a.connected ? `<small class="muted">${esc(a.account || 'Connected')}</small>` : '<small class="muted">Not connected</small>'}</span>${a.connected ? `<button class="btn small ghost" data-click="meet-app-disconnect" data-app="${a.id}">Disconnect</button>` : `<button class="btn small primary" data-click="meet-app-connect" data-app="${a.id}">Connect</button>`}</li>`).join('')}</ul>`
          : '<p class="muted small">Google Meet, Zoom and Microsoft Teams accounts can be connected once Lyrsoft switches them on.</p>'}
      </section>`;
  }

  // The super admin registers Lyrsoft with Google, Zoom and Microsoft here.
  function setupPanel() {
    const s = meet.appSetup;
    if (!s) return '';
    return `
      <section class="panel meeting-apps">
        <div class="panel-head"><h2>Set up meeting apps</h2><span class="badge">Super admin</span></div>
        <p class="muted small">Register Lyrsoft as an OAuth app with each service, then paste its client ID and secret. Redirect URI for all three: <code>${esc(s.redirectUri)}</code> <button class="btn small ghost" data-click="meet-copy" data-url="${esc(s.redirectUri)}">Copy</button></p>
        ${s.apps.map((a) => `
          <form class="stack meeting-app-setup" data-form="meet-app-setup" data-app="${a.id}">
            <h3>${esc(a.name)} ${a.clientId && a.hasSecret ? '<span class="badge ok">● On</span>' : '<span class="badge">Off</span>'}</h3>
            <p class="muted small">${esc(a.setup)} <a href="${esc(a.console)}" target="_blank" rel="noopener">Open console ↗</a></p>
            <label>Client ID<input name="clientId" value="${esc(a.clientId)}" maxlength="300" autocomplete="off" /></label>
            <label>Client secret<input name="clientSecret" type="password" maxlength="500" autocomplete="new-password" placeholder="${a.hasSecret ? 'Saved: leave blank to keep it' : ''}" /></label>
            <div class="row"><button class="btn small primary">Save</button><span class="muted small">A blank client ID switches ${esc(a.name)} off.</span></div>
          </form>`).join('')}
      </section>`;
  }

  function lobbyView() {
    const m = meet.lobby;
    const inCall = call?.meetingId === m.id;
    return `
      <section class="panel lobby">
        <span class="lobby-icon" aria-hidden="true">📹</span>
        <h1>${esc(m.title)}</h1>
        <p class="muted">${esc(whenText(m))} · Host ${esc(nameOf(m.hostEmail, m.names))}</p>
        ${
          m.cancelled
            ? '<p class="auth-error">This meeting was cancelled.</p>'
            : m.externalUrl
              ? `<p>This meeting is on <b>${esc(m.externalLabel || 'another app')}</b>.</p><div class="row lobby-buttons"><a class="btn primary big" href="${esc(m.externalUrl)}" target="_blank" rel="noopener">Join on ${esc(m.externalLabel || 'the app')} ↗</a></div>`
              : inCall
              ? '<p>You’re in this call. <button class="btn small" data-click="meet-show-call">Return to call</button></p>'
              : `<div class="row lobby-buttons">
                  <button class="btn primary big" data-click="meet-join" data-video="1">Join with camera</button>
                  <button class="btn big" data-click="meet-join" data-video="0">Join with audio only</button>
                </div>
                <p class="muted small">Your browser will ask to use your microphone${' '}and camera.</p>`
        }
        <div class="row lobby-links">
          <button class="btn small ghost" data-click="meet-copy" data-url="${esc(m.externalUrl || m.guestUrl || m.joinUrl)}">🔗 Copy ${m.externalUrl ? 'meeting' : m.guestUrl ? 'guest' : 'invite'} link</button>
          ${(m.externalUrl || m.guestUrl) && !m.cancelled ? `<a class="btn small ghost" href="https://wa.me/?text=${encodeURIComponent(`Join my meeting “${m.title}”: ${m.externalUrl || m.guestUrl}`)}" target="_blank" rel="noopener">🟢 Send on WhatsApp</a>` : ''}
          ${m.conv ? `<a class="btn small ghost" href="#/chat/${encodeURIComponent(m.conv)}">💬 Meeting chat</a>` : ''}
          ${m.canManage && !m.cancelled ? `<button class="btn small ghost" data-click="meet-invite" data-id="${esc(m.id)}">+ Invite people</button>` : ''}
          <a class="btn small ghost" href="#/meetings">All meetings</a>
        </div>
      </section>`;
  }

  // ---------------------------------------------------------------- the call
  //
  // A phone-style call screen. With two people the other person fills the screen and your own picture
  // floats in a corner (drag it anywhere; tap it to swap). With more, everyone gets a tile in a grid.
  // Voice calls show the other person's picture large, with the call's timer. While someone's video
  // fills the screen, tapping it hides and shows the buttons.
  //
  // Staying connected: Chime reconnects by itself after short drops ("Reconnecting…"). If it gives up,
  // the call rejoins the same meeting on its own, a few times, before ending. Videos that pause on a
  // weak connection keep their last picture with a "Poor connection" badge, and videos and sound
  // resume when you come back to the app. In the Lyr Chat phone app (LyrApp), sound goes to the
  // earpiece for voice calls and the loudspeaker for video calls, and an "Ongoing call" notification
  // keeps the microphone and camera going while you use other apps.

  const NativeApp = () => (window.Capacitor?.isNativePlatform?.() ? window.Capacitor.Plugins?.LyrApp : null);
  let nativeCallAudio = null; // a promise: does this app build route call sound (LyrApp.callStart)?
  const hasNativeAudio = () =>
    (nativeCallAudio ||= Promise.resolve(NativeApp()?.info?.())
      .then((info) => Boolean(info?.callAudio))
      .catch(() => false));
  let hangupListener = null;
  let routeListener = null;

  const FINAL_CODES = new Set([1, 2, 3, 4, 5, 21, 22]); // left, joined elsewhere, rejected, full, meeting ended, nobody there, removed
  const REJOIN_WAITS = [1000, 2500, 5000, 8000, 12000];

  function callRoot() {
    let root = document.getElementById('call-root');
    if (!root) {
      root = document.createElement('div');
      root.id = 'call-root';
      document.body.append(root);
    }
    return root;
  }

  const clock = (ms) => {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600);
    const mm = String(Math.floor((s % 3600) / 60)).padStart(h ? 2 : 1, '0');
    return `${h ? `${h}:` : ''}${mm}:${String(s % 60).padStart(2, '0')}`;
  };

  function statusText() {
    if (!call) return '';
    if (call.reconnecting) return 'Reconnecting…';
    if (call.ringing) return 'Ringing…';
    const others = call.people.size - 1;
    if (!call.connectedAt) return call.started ? (call.waitText || 'Waiting for others…') : 'Connecting…';
    const time = clock(Date.now() - call.connectedAt);
    if (others < 1) return `${time} · ${call.calleeName ? 'Reconnecting…' : 'Waiting…'}`;
    return others > 1 ? `${time} · ${call.people.size} people` : time;
  }

  // The other person in a two-person call (or whoever we're calling, while it rings).
  const otherPerson = () => (call ? [...call.people.values()].find((p) => !p.local) : null);
  const layoutOf = () => {
    if (!call || call.contentTileId) return 'grid';
    const n = call.people.size;
    return n <= 1 ? 'solo' : n === 2 ? 'duo' : 'grid';
  };
  const anyVideo = () => [...(call?.people.values() || [])].some((p) => p.tileId && !(p.local && !call.camera));

  function renderCall() {
    const root = callRoot();
    if (!call) {
      root.replaceChildren();
      root.hidden = true;
      root.className = '';
      return;
    }
    root.hidden = false;
    root.classList.toggle('minimized', call.minimized);
    if (!root.querySelector('.call')) {
      root.innerHTML = `
        <div class="call" role="dialog" aria-label="Call">
          <header class="call-head">
            <button class="call-round small call-min" data-call="minimize" title="Minimize (the call keeps going)" aria-label="Minimize">${icon('chevronDown')}</button>
            <div class="call-who"><b class="call-title"></b><span class="call-status"></span></div>
            <span class="call-flags"><span class="call-net" hidden title="Weak connection">${icon('signalWeak')}</span><span class="rec-indicator" hidden>● REC <span class="rec-time">0:00</span></span></span>
          </header>
          <div class="call-body">
            <div class="call-stage">
              <div class="call-content" hidden></div>
              <div class="call-grid"></div>
              <div class="call-hero" hidden><span class="call-hero-av"></span></div>
            </div>
            <aside class="call-chat" hidden aria-label="Call chat">
              <header><b>💬 Chat</b><a class="small" href="#/chat/${encodeURIComponent(call.conv || '')}" data-call="open-messages" title="Open in Messages (the call keeps going)">Open in Messages</a><button class="icon-btn" data-call="chat" aria-label="Close chat">✕</button></header>
              <div class="call-chat-host"></div>
            </aside>
          </div>
          <div class="call-banner" hidden></div>
          <footer class="call-controls">
            <div class="call-more" hidden>
              <button class="call-more-item" data-call="share"></button>
              <button class="call-more-item" data-call="record"></button>
              <button class="call-more-item" data-call="invite">${icon('link')}<span>Invite people</span></button>
              <label class="call-volume">${icon('speakerLow')}<input type="range" min="0" max="100" step="5" data-call-volume aria-label="Call volume" />${icon('speaker')}</label>
            </div>
            <div class="call-row">
              <button class="call-btn" data-call="speaker"></button>
              <button class="call-btn" data-call="camera"></button>
              <button class="call-btn" data-call="mic"></button>
              <button class="call-btn" data-call="chat">${icon('chat')}<span>Chat</span></button>
              <button class="call-btn" data-call="more" aria-haspopup="true">${icon('more')}<span>More</span></button>
              <button class="call-btn leave" data-call="leave">${icon('hangup')}<span>End</span></button>
            </div>
          </footer>
          <audio class="call-audio" autoplay playsinline></audio>
        </div>`;
      root.addEventListener('click', onCallClick);
      root.addEventListener('pointerdown', onPipDrag);
      root.addEventListener('input', (event) => {
        if (event.target.matches('[data-call-volume]')) setCallVolume(Number(event.target.value) / 100);
      });
      mountCallChat();
    }
    const el = root.querySelector('.call');
    const layout = layoutOf();
    el.dataset.layout = layout;
    el.classList.toggle('has-video', anyVideo());
    el.classList.toggle('controls-hidden', Boolean(call.controlsHidden) && !call.chatOpen && !call.moreOpen);
    el.classList.toggle('reconnecting', Boolean(call.reconnecting));
    const other = otherPerson();
    root.querySelector('.call-title').textContent = layout === 'grid' ? call.title : other?.name || call.calleeName || call.title;
    root.querySelector('.call-status').textContent = statusText();
    root.querySelector('.call-net').hidden = !call.poor || call.reconnecting;
    const banner = root.querySelector('.call-banner');
    banner.hidden = !call.reconnecting;
    banner.innerHTML = call.reconnecting ? `<span class="call-spinner" aria-hidden="true"></span>${navigator.onLine === false ? 'No internet. Waiting for the connection…' : 'Reconnecting…'}` : '';
    const set = (name, on, onLabel, offLabel, onIcon, offIcon, disabled = false) => {
      const button = root.querySelector(`[data-call="${name}"]`);
      if (!button) return;
      button.innerHTML = `${on ? onIcon : offIcon}<span>${on ? onLabel : offLabel}</span>`;
      button.classList.toggle('off', !on);
      button.disabled = disabled;
    };
    set('mic', !call.muted, 'Mute', 'Unmute', icon('mic'), icon('micOff'));
    set('camera', call.camera, 'Video off', 'Video', icon('video'), icon('videoOff'));
    root.querySelector('[data-call="camera"]').classList.remove('off');
    root.querySelector('[data-call="camera"]').classList.toggle('active', call.camera);
    root.querySelector('[data-call="mic"]').classList.toggle('off', call.muted);
    const route = call.route;
    const speakerIcon = route === 'bluetooth' ? icon('bluetooth') : route === 'headset' ? icon('headphones') : call.speaker ? icon('speaker') : icon('speakerLow');
    const speakerLabel = call.speaker ? 'Speaker' : route === 'bluetooth' ? 'Bluetooth' : route === 'headset' ? 'Headset' : 'Speaker';
    const sp = root.querySelector('[data-call="speaker"]');
    sp.innerHTML = `${speakerIcon}<span>${speakerLabel}</span>`;
    sp.classList.toggle('active', Boolean(call.speaker));
    sp.classList.remove('off');
    sp.title = call.speaker ? 'Loudspeaker on: tap for the earpiece' : 'Tap to use the loudspeaker';
    set('share', call.sharing, 'Stop sharing screen', 'Share screen', icon('screen'), icon('screen'), !navigator.mediaDevices?.getDisplayMedia);
    set('record', Boolean(recorder), 'Stop recording', 'Record', icon('stop'), icon('record'), !canRecord());
    root.querySelector('[data-call="share"]').hidden = !navigator.mediaDevices?.getDisplayMedia;
    root.querySelector('[data-call="record"]').hidden = !canRecord();
    root.querySelector('.call-more').hidden = !call.moreOpen;
    const slider = root.querySelector('[data-call-volume]');
    if (slider && document.activeElement !== slider) slider.value = String(Math.round((call.volume ?? 1) * 100));
    root.querySelector('[data-call="more"]').classList.toggle('active', Boolean(call.moreOpen || call.sharing || recorder));
    showFlip();
    const chatButton = root.querySelector('.call-controls [data-call="chat"]');
    chatButton.classList.toggle('active', call.chatOpen);
    chatButton.innerHTML = `${icon('chat')}<span>Chat</span>${call.chatUnread && !call.chatOpen ? `<b class="call-badge">${call.chatUnread}</b>` : ''}`;
    chatButton.hidden = !call.conv;
    root.querySelector('.call-chat').hidden = !call.chatOpen;
    el.classList.toggle('chat-open', call.chatOpen);
    renderTiles();
  }

  // One tile per person; their video (or their initial) fills it. Shared screens get the big stage.
  function renderTiles() {
    const root = callRoot();
    const grid = root.querySelector('.call-grid');
    const content = root.querySelector('.call-content');
    if (!grid || !call) return;
    const people = [...call.people.values()];
    const layout = layoutOf();
    grid.dataset.count = String(Math.min(people.length, 9));
    for (const person of people) {
      let tile = grid.querySelector(`[data-attendee="${CSS.escape(person.attendeeId)}"]`);
      if (!tile) {
        tile = document.createElement('div');
        tile.className = 'call-tile';
        tile.dataset.attendee = person.attendeeId;
        tile.innerHTML = '<video autoplay playsinline muted></video><span class="tile-avatar"></span><span class="tile-name"></span><span class="tile-paused" hidden>Poor connection · video paused</span>';
        // Flip sits on your own picture, like a phone camera's switch button.
        if (person.local) tile.insertAdjacentHTML('beforeend', `<button class="tile-flip" data-call="flip" title="Switch camera" aria-label="Switch between front and rear camera" hidden>${icon('flip')}</button>`);
        grid.append(tile);
      }
      tile.querySelector('.tile-avatar').textContent = initial(person.name);
      tile.querySelector('.tile-name').textContent = `${person.local ? 'You' : person.name}${person.muted ? ' 🔇' : ''}`;
      tile.classList.toggle('has-video', Boolean(person.tileId) && !(person.local && !call.camera));
      tile.classList.toggle('speaking', Boolean(person.speaking) && !person.muted);
      tile.querySelector('.tile-paused').hidden = !person.paused;
      // Two people: the other person is big and you float in a corner (tap your picture to swap).
      const big = layout === 'duo' ? (call.swapped ? person.local : !person.local) : layout === 'solo';
      tile.classList.toggle('main', layout !== 'grid' && big);
      tile.classList.toggle('pip', layout === 'duo' && !big);
      if (tile.classList.contains('pip') && call.pipPos) {
        tile.style.left = `${call.pipPos.x}px`;
        tile.style.top = `${call.pipPos.y}px`;
        tile.style.right = tile.style.bottom = 'auto';
      } else tile.style.left = tile.style.top = tile.style.right = tile.style.bottom = '';
    }
    for (const tile of grid.querySelectorAll('.call-tile')) {
      if (!call.people.has(tile.dataset.attendee)) tile.remove();
    }
    // Voice call or ringing: the other person's (or callee's) picture, big, in the middle.
    const hero = root.querySelector('.call-hero');
    const main = people.find((p) => (layout === 'duo' ? (call.swapped ? p.local : !p.local) : layout === 'solo'));
    const heroOn = layout !== 'grid' && !(main?.tileId && !(main.local && !call.camera));
    hero.hidden = !heroOn;
    if (heroOn) {
      const who = layout === 'solo' ? call.calleeName || call.title : main?.name || call.title;
      hero.querySelector('.call-hero-av').textContent = initial(who);
      hero.classList.toggle('speaking', Boolean(main && !main.local && main.speaking && !main.muted));
      hero.classList.toggle('ringing', Boolean(call.ringing));
    }
    showFlip();
    content.hidden = !call.contentTileId;
    root.querySelector('.call-stage').classList.toggle('with-content', Boolean(call.contentTileId));
  }

  // Flip shows while the camera is on and there's more than one camera (phones), or the count isn't known yet.
  function showFlip() {
    for (const b of callRoot().querySelectorAll('[data-call="flip"]')) b.hidden = !call?.camera || call.cameraCount === 1;
  }

  // Drag your floating picture anywhere; it settles in the nearest corner, like WhatsApp.
  function onPipDrag(event) {
    const tile = event.target.closest('.call-tile.pip');
    if (!tile || !call || event.target.closest('button')) return;
    const stage = callRoot().querySelector('.call-grid').getBoundingClientRect();
    const start = tile.getBoundingClientRect();
    const dx = event.clientX - start.left;
    const dy = event.clientY - start.top;
    let moved = false;
    tile.setPointerCapture?.(event.pointerId);
    tile.classList.add('dragging');
    const move = (e) => {
      const x = Math.min(Math.max(e.clientX - dx - stage.left, 8), stage.width - start.width - 8);
      const y = Math.min(Math.max(e.clientY - dy - stage.top, 8), stage.height - start.height - 8);
      if (Math.abs(e.clientX - event.clientX) + Math.abs(e.clientY - event.clientY) > 6) moved = true;
      Object.assign(tile.style, { left: `${x}px`, top: `${y}px`, right: 'auto', bottom: 'auto' });
    };
    const up = () => {
      tile.removeEventListener('pointermove', move);
      tile.removeEventListener('pointerup', up);
      tile.removeEventListener('pointercancel', up);
      tile.classList.remove('dragging');
      if (!call) return;
      if (!moved) {
        // A tap swaps who's big.
        call.swapped = !call.swapped;
        call.pipPos = null;
        return renderTiles();
      }
      const r = tile.getBoundingClientRect();
      const left = r.left - stage.left < stage.width / 2 - r.width / 2;
      const top = r.top - stage.top < stage.height / 2 - r.height / 2;
      call.pipPos = { x: left ? 12 : stage.width - r.width - 12, y: top ? 12 : stage.height - r.height - 12 };
      renderTiles();
    };
    tile.addEventListener('pointermove', move);
    tile.addEventListener('pointerup', up);
    tile.addEventListener('pointercancel', up);
  }

  // While video fills the screen, the buttons fade away after a few seconds; a tap brings them back.
  function poke() {
    if (!call) return;
    clearTimeout(call.hideTimer);
    if (call.controlsHidden) {
      call.controlsHidden = false;
      renderCall();
    }
    call.hideTimer = setTimeout(() => {
      if (!call || call.minimized || call.chatOpen || call.moreOpen || layoutOf() === 'grid' || !anyVideo()) return;
      call.controlsHidden = true;
      renderCall();
    }, 5000);
  }

  // The chat panel stays mounted (hidden) for the whole call, so new messages count up on the button.
  function mountCallChat() {
    if (!call?.conv || !chat) return;
    const host = callRoot().querySelector('.call-chat-host');
    const view = chat.viewFor(call.conv);
    view.onNewMessage = () => {
      if (!call || call.chatOpen) return;
      call.chatUnread = (call.chatUnread || 0) + 1;
      renderCall();
    };
    call.chatView = view;
    view.mount(host).catch(() => {});
  }

  function toggleCallChat() {
    call.chatOpen = !call.chatOpen;
    call.moreOpen = false;
    if (call.chatOpen) {
      call.chatUnread = 0;
      // If Messages took the conversation meanwhile, bring it back into the panel.
      const host = callRoot().querySelector('.call-chat-host');
      if (call.chatView && call.chatView.el !== host) call.chatView.mount(host).catch(() => {});
    }
    renderCall();
    if (call.chatOpen) {
      call.chatView?.scrollToEnd();
      if (window.matchMedia('(pointer: fine)').matches) call.chatView?.focus();
    }
  }

  // `options`: { title, calleeName, ringing } from Lyr Chat, which knows who it's calling.
  async function joinCall(meetingId, withVideo, options = {}) {
    if (call) {
      if (call.meetingId === meetingId) return showCall();
      await leaveCall();
    }
    const me = getMe();
    call = {
      meetingId,
      title: options.title || 'Call',
      titleFixed: Boolean(options.title),
      calleeName: options.calleeName || null,
      ringing: Boolean(options.ringing),
      joinUrl: '',
      conv: null,
      meeting: null,
      chatOpen: false,
      chatUnread: 0,
      chatView: null,
      names: {},
      session: null,
      av: null,
      selfId: null,
      people: new Map(),
      muted: false,
      camera: false,
      wantVideo: Boolean(withVideo),
      facing: 'user', // front camera first
      cameraDeviceId: null,
      cameraCount: null,
      sharing: false,
      contentTileId: null,
      minimized: false,
      speaker: Boolean(withVideo), // video calls on the loudspeaker, voice calls on the earpiece
      route: null,
      started: false,
      connectedAt: null,
      reconnecting: false,
      poor: false,
      me,
    };
    const mine = call;
    renderCall();
    try {
      await connect(mine);
    } catch (error) {
      if (call === mine) cleanupCall();
      throw error;
    }
    if (call !== mine) return;
    await startCallAudio();
    call.clock = setInterval(() => {
      const node = call && !call.minimized && callRoot().querySelector('.call-status');
      if (node) node.textContent = statusText();
    }, 1000);
    keepAwake();
    if (callRoute) history.replaceState(null, '', `#/meet/${encodeURIComponent(meetingId)}`);
    render();
    onCallChange(callInfo());
    poke();
  }

  // Joins (or rejoins) the Chime meeting for `target`, keeping the call screen as it is.
  async function connect(target) {
    const data = await api('POST', `/meetings/${encodeURIComponent(target.meetingId)}/join`, meet.key ? { k: meet.key } : undefined);
    if (call !== target) return;
    Object.assign(target, {
      joinUrl: data.meeting.guestUrl || data.meeting.joinUrl,
      conv: target.conv || data.conv || data.meeting.conv,
      meeting: data.meeting,
      names: data.names || {},
    });
    if (!target.titleFixed) target.title = data.meeting.title;
    const sdk = await import('./chime-sdk.js');
    const logger = new sdk.ConsoleLogger('lyrsoft-meet', sdk.LogLevel.ERROR);
    const deviceController = new sdk.DefaultDeviceController(logger);
    const config = new sdk.MeetingSessionConfiguration(data.chime.meeting, data.chime.attendee);
    // On a weak connection a paused video keeps its last picture instead of going black.
    config.keepLastFrameWhenPaused = true;
    // Chime retries for this long by itself; after that we rejoin from scratch (rejoin()).
    config.reconnectTimeoutMs = 45_000;
    const session = new sdk.DefaultMeetingSession(config, logger, deviceController);
    const av = session.audioVideo;
    const live = () => call === target && target.av === av;
    const me = target.me;
    target.session = session;
    target.av = av;
    target.selfId = data.chime.attendee.AttendeeId;
    for (const [id, p] of target.people) if (p.local && id !== target.selfId) target.people.delete(id);

    const personFor = (attendeeId, externalUserId) => {
      // Content shares join as "<attendeeId>#content"; they aren't people.
      if (attendeeId.includes('#content')) return null;
      if (!target.people.has(attendeeId)) {
        const email = externalUserId || '';
        target.people.set(attendeeId, { attendeeId, email, name: attendeeId === target.selfId ? me.name || me.email : nameOf(email, target.names), local: attendeeId === target.selfId });
      }
      return target.people.get(attendeeId);
    };
    personFor(target.selfId, me.email);

    av.realtimeSubscribeToAttendeeIdPresence((attendeeId, present, externalUserId) => {
      if (!live()) return;
      if (!present) {
        if (attendeeId === target.selfId) return;
        target.people.delete(attendeeId);
      } else {
        const person = personFor(attendeeId, externalUserId);
        if (person && !person.subscribed) {
          person.subscribed = true;
          av.realtimeSubscribeToVolumeIndicator(attendeeId, (_id, volume, muted) => {
            if (!live() || !target.people.has(attendeeId)) return;
            const p = target.people.get(attendeeId);
            const speaking = (volume || 0) > 0.12;
            if (p.speaking !== speaking || p.muted !== Boolean(muted)) {
              Object.assign(p, { speaking, muted: Boolean(muted) });
              renderTiles();
            }
          });
        }
      }
      if (target.people.size > 1) {
        target.ringing = false;
        target.connectedAt ||= Date.now();
      }
      renderCall();
      onCallChange(callInfo());
    });

    av.addObserver({
      videoTileDidUpdate(tile) {
        if (!live() || !tile.boundAttendeeId) return;
        if (tile.isContent) {
          target.contentTileId = tile.tileId;
          renderCall();
          let video = callRoot().querySelector('.call-content video');
          if (!video) {
            callRoot().querySelector('.call-content').innerHTML = '<video autoplay playsinline muted></video><span class="tile-name">Shared screen</span>';
            video = callRoot().querySelector('.call-content video');
          }
          av.bindVideoElement(tile.tileId, video);
          return;
        }
        const person = personFor(tile.boundAttendeeId, tile.boundExternalUserId);
        if (!person) return;
        person.tileId = tile.tileId;
        person.paused = Boolean(tile.paused) && !tile.localTile;
        renderCall();
        const video = callRoot().querySelector(`[data-attendee="${CSS.escape(tile.boundAttendeeId)}"] video`);
        if (video) {
          av.bindVideoElement(tile.tileId, video);
          video.play?.().catch(() => {});
        }
        video?.classList.toggle('mirror', Boolean(tile.localTile) && target.facing !== 'environment');
        poke();
      },
      videoTileWasRemoved(tileId) {
        if (!live()) return;
        if (target.contentTileId === tileId) {
          target.contentTileId = null;
          callRoot().querySelector('.call-content').innerHTML = '';
        }
        for (const person of target.people.values()) if (person.tileId === tileId) Object.assign(person, { tileId: null, paused: false });
        renderCall();
      },
      audioVideoDidStartConnecting(reconnecting) {
        if (!live() || !reconnecting) return;
        target.reconnecting = true;
        renderCall();
      },
      audioVideoDidStart() {
        if (!live()) return;
        target.started = true;
        target.reconnecting = false;
        target.poor = false;
        renderCall();
        resumeMedia();
      },
      audioVideoDidStop(status) {
        if (!live()) return;
        const code = status?.statusCode?.();
        if (code === undefined || FINAL_CODES.has(code)) {
          cleanupCall();
          if (code === 2) toast('You joined this call on another device.');
          else if (code === 5) toast('The call ended.');
          else if (code !== 1 && code !== undefined) toast('The call ended.');
          return;
        }
        // The connection dropped for good (network change, phone asleep…): join again by ourselves.
        rejoin(target);
      },
      connectionDidBecomePoor() {
        if (!live()) return;
        target.poor = true;
        renderCall();
      },
      connectionDidSuggestStopVideo() {
        if (!live()) return;
        target.poor = true;
        // Send a lighter picture rather than stopping it.
        try {
          av.setVideoMaxBandwidthKbps(250);
        } catch {}
        renderCall();
      },
      connectionDidBecomeGood() {
        if (!live()) return;
        target.poor = false;
        try {
          av.setVideoMaxBandwidthKbps(800);
        } catch {}
        renderCall();
      },
      videoSendDidBecomeUnavailable() {
        if (!live()) return;
        toast('Too many cameras on in this call. Others can still hear you.');
      },
      contentShareDidStop() {
        if (!live()) return;
        target.sharing = false;
        renderCall();
      },
    });

    renderCall();
    try {
      const mics = await av.listAudioInputDevices();
      if (mics.length) await av.startAudioInput(mics[0].deviceId);
      else toast('No microphone found. Others won’t hear you.');
    } catch {
      toast('Microphone blocked. Allow it in your browser’s site settings to talk.');
    }
    if (target.muted) av.realtimeMuteLocalAudio();
    const audio = callRoot().querySelector('.call-audio');
    await av.bindAudioElement(audio);
    // A smooth, light picture: 640×480 at 15 fps holds up on phone data much better than HD.
    try {
      av.chooseVideoInputQuality(640, 480, 15);
      av.setVideoMaxBandwidthKbps(800);
    } catch {}
    av.start();
    if (!live()) return;
    if (target.wantVideo) {
      target.camera = false;
      await toggleCamera();
    }
  }

  // Joins again after the connection was lost, with a few tries spaced out; waits for the internet
  // to come back first. The other person's screen shows "Reconnecting…" meanwhile.
  async function rejoin(target) {
    if (target.rejoining) return;
    target.rejoining = true;
    target.reconnecting = true;
    const old = target.av;
    target.av = null; // ignore the old session from now on
    try {
      old?.stopLocalVideoTile();
      old?.stopVideoInput();
      old?.stopAudioInput();
      old?.stop();
    } catch {}
    // Everyone else is listed again as the new connection reports them.
    for (const [id, p] of target.people) if (!p.local) target.people.delete(id);
    for (const p of target.people.values()) Object.assign(p, { tileId: null, paused: false, subscribed: false });
    target.contentTileId = null;
    target.sharing = false;
    renderCall();
    for (const wait of REJOIN_WAITS) {
      if (call !== target) return;
      if (navigator.onLine === false) await new Promise((resolve) => {
        const done = () => {
          window.removeEventListener('online', done);
          resolve();
        };
        window.addEventListener('online', done);
        setTimeout(done, 30_000);
      });
      await new Promise((resolve) => setTimeout(resolve, wait));
      if (call !== target) return;
      try {
        target.wantVideo = target.camera || target.wantVideo;
        await connect(target);
        target.rejoining = false;
        return;
      } catch {}
    }
    if (call === target) {
      toast('Connection lost. The call ended.');
      cleanupCall();
    }
  }

  const callInfo = () => (call ? { meetingId: call.meetingId, people: call.people.size, conv: call.conv, reconnecting: Boolean(call.reconnecting) } : null);

  // ---- sound: earpiece, loudspeaker or headset

  async function startCallAudio() {
    if (!call) return;
    if (await hasNativeAudio()) {
      const app = NativeApp();
      try {
        const r = await app.callStart({ video: call.wantVideo, speaker: call.speaker, title: call.calleeName || call.title });
        if (call) Object.assign(call, { route: r?.route || null, speaker: Boolean(r?.speaker), native: true });
      } catch {}
      if (!hangupListener) hangupListener = app.addListener?.('hangup', () => leaveCall());
      if (!routeListener) {
        routeListener = app.addListener?.('audioRoute', (r) => {
          if (!call?.native) return;
          Object.assign(call, { route: r?.route || null, speaker: Boolean(r?.speaker) });
          toast(r?.route === 'bluetooth' ? 'Bluetooth' : r?.route === 'headset' ? 'Headset' : r?.speaker ? 'Speaker' : 'Earpiece');
          renderCall();
        });
      }
    } else if (call.speaker) {
      // Browsers: a video call starts on the loudspeaker where the browser can choose it.
      call.speaker = false;
      await toggleSpeaker(true);
    }
    renderCall();
  }

  // Speaker. In the Lyr Chat app it switches between the earpiece (or headset) and the loudspeaker,
  // like a phone call. In browsers that can choose where sound plays (Chrome, Edge, Android Chrome) it
  // picks the loudspeaker; elsewhere it makes the call louder through Web Audio with a limiter.
  async function toggleSpeaker(quiet = false) {
    const on = !call.speaker;
    if (call.native) {
      try {
        const r = await NativeApp().callSpeaker({ on });
        Object.assign(call, { speaker: Boolean(r?.speaker), route: r?.route || null });
        if (!quiet) toast(call.speaker ? 'Speaker on' : call.route === 'bluetooth' ? 'Bluetooth' : call.route === 'headset' ? 'Headset' : 'Earpiece');
      } catch {
        toast('Couldn’t switch the speaker.');
      }
      return renderCall();
    }
    const audio = callRoot().querySelector('.call-audio');
    let switched = false;
    if (typeof audio?.setSinkId === 'function' && call.av) {
      try {
        const outputs = await call.av.listAudioOutputDevices();
        const target = on ? outputs.find((d) => /speaker/i.test(d.label)) : outputs.find((d) => /earpiece|receiver|handset/i.test(d.label)) || outputs.find((d) => d.deviceId === 'default');
        if (target) {
          await call.av.chooseAudioOutput(target.deviceId);
          switched = true;
        }
      } catch {}
    }
    // Browsers that can't pick an output play through the device's one speaker: the volume buttons
    // and Call volume (under More) set how loud. (Boosting through Web Audio used to make people hear
    // their own echo, since the browser's echo cancelling doesn't cover that path.)
    call.speaker = on;
    if (!quiet) toast(switched ? (on ? 'Speaker on' : 'Speaker off') : 'Use your volume buttons, or Call volume under ⋯ More.');
    renderCall();
  }

  // Call volume, from the slider under More: the phone's call volume in the app, the call's sound elsewhere.
  async function setCallVolume(level) {
    if (!call) return;
    call.volume = level;
    if (call.native) {
      const r = await NativeApp().callVolume?.({ level }).catch(() => null);
      if (r && call) call.volume = r.level;
      return;
    }
    const audio = callRoot().querySelector('.call-audio');
    if (audio) audio.volume = Math.min(1, Math.max(0, level));
  }

  // ---- keeping the call alive

  // The screen stays on during a call (browsers with Wake Lock; the app does this natively).
  async function keepAwake() {
    if (!call || document.hidden || call.wakeLock) return;
    try {
      call.wakeLock = await navigator.wakeLock?.request('screen');
      call.wakeLock?.addEventListener?.('release', () => call && (call.wakeLock = null));
    } catch {}
  }

  // Back in the app: start any paused video or sound again, and the camera if the phone stopped it.
  function resumeMedia() {
    if (!call) return;
    for (const media of callRoot().querySelectorAll('video, audio')) {
      if (media.paused && media.srcObject) media.play().catch(() => {});
    }
    const local = call.av?.getLocalVideoTile?.()?.state?.()?.boundVideoStream;
    const ended = local?.getVideoTracks?.().some((t) => t.readyState === 'ended');
    if (call.camera && ended) {
      call.camera = false;
      toggleCamera();
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !call) return;
    resumeMedia();
    keepAwake();
    poke();
  });
  window.addEventListener('online', () => call && renderCall());
  window.addEventListener('offline', () => {
    if (!call) return;
    call.reconnecting = true;
    renderCall();
  });

  // ---- camera

  // Cameras: phones have a front ("user") and a rear ("environment") one. Asking by facing mode works
  // on phones whatever the cameras are called; computers with one camera just get that one.
  async function startCamera(facing) {
    const { av } = call;
    try {
      await av.startVideoInput({ facingMode: { exact: facing } });
    } catch {
      // No camera facing that way (most computers): use the next camera in the list instead.
      const cameras = await av.listVideoInputDevices();
      if (!cameras.length) throw new Error('No camera found.');
      const current = call.cameraDeviceId;
      const next = cameras[(cameras.findIndex((c) => c.deviceId === current) + 1) % cameras.length] || cameras[0];
      await av.startVideoInput(next.deviceId);
      call.cameraDeviceId = next.deviceId;
    }
    call.facing = facing;
    call.cameraCount = (await av.listVideoInputDevices().catch(() => [])).length;
  }

  async function toggleCamera() {
    const { av } = call;
    if (!av) return;
    try {
      if (call.camera) {
        av.stopLocalVideoTile();
        await av.stopVideoInput();
        call.camera = false;
        call.wantVideo = false;
      } else {
        await startCamera(call.facing || 'user');
        av.startLocalVideoTile();
        call.camera = true;
        call.wantVideo = true;
        // Like WhatsApp: turning video on in a call on the earpiece moves it to the loudspeaker.
        if (call.native && !call.speaker && call.route === 'earpiece') await toggleSpeaker(true);
      }
      if (call.native) NativeApp().callVideo?.({ on: call.camera, title: call.calleeName || call.title }).catch(() => {});
    } catch (error) {
      toast(error.message === 'No camera found.' ? 'No camera found.' : 'Camera blocked. Allow it in your settings.');
    }
    renderCall();
    mirrorSelf();
    poke();
  }

  // Switches between the front and rear camera while the video keeps going.
  async function flipCamera() {
    if (!call.camera) return;
    const button = callRoot().querySelector('.tile-flip');
    button?.classList.remove('spin');
    void button?.offsetWidth; // restart the turn animation
    button?.classList.add('spin');
    try {
      await startCamera(call.facing === 'environment' ? 'user' : 'environment');
      toast(call.facing === 'environment' ? 'Rear camera' : 'Front camera');
    } catch {
      toast('Couldn’t switch camera.');
    }
    renderCall();
    mirrorSelf();
  }

  // Your own front-camera picture is mirrored, like a mirror; the rear camera isn't, so text reads right.
  function mirrorSelf() {
    const self = call && callRoot().querySelector(`[data-attendee="${CSS.escape(call.selfId || '')}"] video`);
    self?.classList.toggle('mirror', call.facing !== 'environment');
  }

  async function toggleShare() {
    try {
      if (call.sharing) {
        await call.av.stopContentShare();
        call.sharing = false;
      } else {
        await call.av.startContentShareFromScreenCapture();
        call.sharing = true;
      }
    } catch {
      call.sharing = false;
      toast('Screen sharing was cancelled or isn’t supported on this device.');
    }
    renderCall();
  }

  function cleanupCall() {
    if (!call) return;
    const { av, chatView, meetingId, clock: timer, hideTimer, wakeLock } = call;
    clearInterval(timer);
    clearTimeout(hideTimer);
    wakeLock?.release?.().catch?.(() => {});
    // Always (also before the call fully started): the caller's ringing already set up the call audio.
    NativeApp()?.callEnd?.().catch(() => {});
    call = null;
    onCallChange(null, meetingId);
    if (chatView?.el?.closest('#call-root')) chatView.unmount();
    if (chatView) chatView.onNewMessage = () => {};
    try {
      av?.stopLocalVideoTile();
      av?.stopVideoInput();
      av?.stopAudioInput();
      av?.stopContentShare();
    } catch {}
    renderCall();
    render();
  }

  async function leaveCall() {
    if (!call) return;
    const { av } = call;
    try {
      av?.stop();
    } catch {}
    cleanupCall();
  }

  function showCall() {
    if (!call) return;
    call.minimized = false;
    renderCall();
    render();
    poke();
  }

  // Lyr Chat says when the person it's calling hasn't picked up yet.
  function setRinging(ringing) {
    if (!call) return;
    call.ringing = Boolean(ringing) && call.people.size <= 1;
    renderCall();
  }

  async function onCallClick(event) {
    if (!call) return;
    const button = event.target.closest('[data-call]');
    if (!button) {
      // Tapping the picture shows or hides the buttons; tapping a minimized call opens it.
      if (call.minimized) return showCall();
      if (call.moreOpen && !event.target.closest('.call-more')) {
        call.moreOpen = false;
        return renderCall();
      }
      if (event.target.closest('.call-stage') && !event.target.closest('.call-tile.pip')) {
        if (call.controlsHidden) poke();
        else if (anyVideo() && layoutOf() !== 'grid') {
          clearTimeout(call.hideTimer);
          call.controlsHidden = true;
          renderCall();
        }
      }
      return;
    }
    const action = button.dataset.call;
    if (action !== 'more' && button.closest('.call-more')) call.moreOpen = false;
    poke();
    if (action === 'mic') {
      if (!call.av) return;
      call.muted ? call.av.realtimeUnmuteLocalAudio() : call.av.realtimeMuteLocalAudio();
      call.muted = !call.muted;
      navigator.vibrate?.(15);
      renderCall();
    } else if (action === 'camera') await toggleCamera();
    else if (action === 'flip') await flipCamera();
    else if (action === 'speaker') await toggleSpeaker();
    else if (action === 'share') await toggleShare();
    else if (action === 'record') await toggleRecording();
    else if (action === 'more') {
      call.moreOpen = !call.moreOpen;
      if (call.moreOpen && call.native) {
        const r = await NativeApp().callVolume?.({}).catch(() => null);
        if (r && call) call.volume = r.level;
      }
      renderCall();
    } else if (action === 'invite') {
      renderCall();
      if (call.meeting?.canManage) await promptInvite(call.meeting);
      else await copy(call.joinUrl, 'Invite link copied. Ask the host to invite people who aren’t on the list.');
    }
    else if (action === 'chat') toggleCallChat();
    else if (action === 'open-messages') {
      // The link navigates; shrink the call so Messages shows, and the call keeps going.
      call.minimized = true;
      call.chatOpen = false;
      renderCall();
      render();
    }
    else if (action === 'minimize') {
      call.minimized = !call.minimized;
      call.moreOpen = false;
      renderCall();
      render();
    } else if (action === 'leave') await leaveCall();
  }

  // ---------------------------------------------------------------- recording

  async function toggleRecording() {
    if (recorder) return stopRecording();
    if (!canRecord()) return toast('Screen recording needs Chrome, Edge or Firefox on a computer.');
    let display;
    try {
      display = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: true });
    } catch {
      return toast('Recording was cancelled.');
    }
    // Mix the screen's own audio, your microphone and (in a call) everyone else into one track.
    const context = new AudioContext();
    const mix = context.createMediaStreamDestination();
    const extra = [];
    if (display.getAudioTracks().length) context.createMediaStreamSource(new MediaStream(display.getAudioTracks())).connect(mix);
    try {
      const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true } });
      extra.push(mic);
      context.createMediaStreamSource(mic).connect(mix);
    } catch {}
    const callAudio = document.querySelector('#call-root .call-audio')?.srcObject;
    if (callAudio?.getAudioTracks?.().length) context.createMediaStreamSource(callAudio).connect(mix);
    const stream = new MediaStream([...display.getVideoTracks(), ...mix.stream.getAudioTracks()]);
    const mimeType = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'].find((type) => MediaRecorder.isTypeSupported(type)) || '';
    const chunks = [];
    const media = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    media.ondataavailable = (event) => event.data.size && chunks.push(event.data);
    media.onstop = () => {
      const type = media.mimeType || 'video/webm';
      const blob = new Blob(chunks, { type });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `Lyrsoft recording ${new Date().toISOString().slice(0, 16).replace('T', ' ').replace(':', '.')}.${type.includes('mp4') ? 'mp4' : 'webm'}`;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      for (const track of [...display.getTracks(), ...extra.flatMap((s) => s.getTracks())]) track.stop();
      context.close();
      toast(`Recording saved (${Math.max(1, Math.round(blob.size / 1024 / 1024))} MB) to your downloads.`);
    };
    // Stopping the share from the browser's own bar ends the recording too.
    display.getVideoTracks()[0].addEventListener('ended', () => stopRecording());
    media.start(1000);
    const startedAt = Date.now();
    recorder = {
      media,
      timer: setInterval(() => {
        const seconds = Math.floor((Date.now() - startedAt) / 1000);
        for (const node of document.querySelectorAll('.rec-time')) node.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
      }, 1000),
    };
    for (const node of document.querySelectorAll('.rec-indicator')) node.hidden = false;
    toast(call ? 'Recording. Let everyone in the call know.' : 'Recording your screen.');
    if (call) renderCall();
    render();
  }

  function stopRecording() {
    if (!recorder) return;
    const { media, timer } = recorder;
    recorder = null;
    clearInterval(timer);
    if (media.state !== 'inactive') media.stop();
    for (const node of document.querySelectorAll('.rec-indicator')) node.hidden = true;
    if (call) renderCall();
    render();
  }

  // ---------------------------------------------------------------- page actions

  // Everyone I can invite: people who share a workspace with me (staff: everyone).
  async function contacts() {
    if (!meet.contacts) meet.contacts = meet.list?.contacts || (await api('GET', '/meetings')).contacts;
    return meet.contacts;
  }

  // The invite pop-up: search existing people, or type any email. `meeting` is the API's meeting.
  async function promptInvite(meeting) {
    const id = meeting.id;
    const choosing = pickPeople({
      contacts: await contacts(),
      title: `Invite people to “${meeting.title}”`,
      allowEmail: true,
      exclude: [meeting.hostEmail, ...meeting.invitees],
      submitLabel: 'Send invitations',
      extraHtml: `<p class="muted small invite-link-row">Or share the link: <button type="button" class="btn small ghost" data-copy-link>🔗 Copy invite link</button></p>`,
    });
    document.querySelector('.people-dialog [data-copy-link]')?.addEventListener('click', () => copy(meeting.guestUrl || meeting.joinUrl, meeting.guestUrl ? 'Guest link copied: anyone who opens it and signs in can join' : 'Invite link copied'));
    const picked = await choosing;
    if (!picked) return;
    try {
      const { meeting: updated, emailed } = await api('POST', `/meetings/${encodeURIComponent(id)}/invite`, { invitees: picked.emails });
      if (meet.lobby?.id === id) meet.lobby = updated;
      if (meet.list) meet.list.meetings = meet.list.meetings.map((m) => (m.id === id ? updated : m));
      if (call?.meetingId === id) call.meeting = updated;
      toast(`Invited ${picked.emails.length} ${picked.emails.length === 1 ? 'person' : 'people'}. ${emailed} email${emailed === 1 ? '' : 's'} sent.`);
      render();
    } catch (error) {
      toast(error.message);
    }
  }

  const clickActions = {
    'meet-join': async (target) => {
      try {
        await joinCall(meet.lobby.id, target.dataset.video === '1');
      } catch (error) {
        cleanupCall();
        toast(error.message || 'Couldn’t join the call.');
      }
    },
    'meet-show-call': () => showCall(),
    'meet-copy': (target) => copy(target.dataset.url, 'Meeting link copied'),
    'meet-invite': (target) => {
      const meeting = meet.lobby?.id === target.dataset.id ? meet.lobby : meet.list?.meetings.find((m) => m.id === target.dataset.id);
      if (meeting) promptInvite(meeting);
    },
    'meet-browse': async () => {
      const field = document.querySelector('.meeting-form [data-invitee-field]');
      const picked = await pickPeople({ contacts: await contacts(), title: 'Choose people to invite', allowEmail: true, exclude: field.chosenEmails(), submitLabel: 'Add' });
      if (picked) field.addPeople(picked.emails.map((email) => ({ email })));
    },
    'meet-cancel': async (target) => {
      if (!confirm('Cancel this meeting? Everyone invited gets an email.')) return;
      try {
        await api('DELETE', `/meetings/${encodeURIComponent(target.dataset.id)}`);
        meet.list = await api('GET', '/meetings');
        render();
        toast('Meeting cancelled');
      } catch (error) {
        toast(error.message);
      }
    },
    'meet-delete': async (target) => {
      if (!confirm('Delete this meeting and its group chat for everyone? Nobody is emailed. This can’t be undone.')) return;
      try {
        await api('DELETE', `/meetings/${encodeURIComponent(target.dataset.id)}?forever=1`);
        meet.list = await api('GET', '/meetings');
        render();
        toast('Meeting deleted');
      } catch (error) {
        toast(error.message);
      }
    },
    'meet-instant': async () => {
      try {
        const { meeting } = await api('POST', '/meetings', { title: `${getMe().name || getMe().email}’s call`, durationMin: 60, timeZone, notify: false });
        go(`#/meet/${encodeURIComponent(meeting.id)}`);
      } catch (error) {
        toast(error.message);
      }
    },
    'meet-record': () => toggleRecording(),
    'meet-app-connect': async (target) => {
      target.disabled = true;
      try {
        location.href = (await api('POST', `/meeting-apps/${target.dataset.app}/connect`)).url;
      } catch (error) {
        target.disabled = false;
        toast(error.message);
      }
    },
    'meet-app-disconnect': async (target) => {
      if (!confirm('Disconnect this account? Meetings already made on it stay there.')) return;
      try {
        await api('DELETE', `/meeting-apps/${target.dataset.app}`);
        await loadApps();
        render();
      } catch (error) {
        toast(error.message);
      }
    },
  };

  const changeActions = {
    'meet-app': (target) => {
      meet.app = target.value;
      const linkField = document.querySelector('[data-for-app="link"]');
      if (linkField) linkField.hidden = target.value !== 'link';
    },
  };

  const formActions = {
    'meet-schedule': async (form, data) => {
      meet.scheduling = true;
      form.querySelector('[type="submit"]').disabled = true;
      try {
        const { meeting, emailed } = await api('POST', '/meetings', {
          title: data.get('title'),
          startsAt: new Date(data.get('startsAt')).toISOString(),
          durationMin: Number(data.get('durationMin')),
          invitees: data.get('invitees'),
          timeZone,
          notify: data.get('notify') === 'on',
          app: data.get('app') || 'lyrsoft',
          link: data.get('link') || undefined,
        });
        meet.list = await api('GET', '/meetings');
        toast(`“${meeting.title}” scheduled${emailed ? `. ${emailed} invitation${emailed === 1 ? '' : 's'} emailed.` : '.'}`);
      } catch (error) {
        toast(error.message);
      }
      meet.scheduling = false;
      render();
    },
    'meet-app-setup': async (form, data) => {
      const button = form.querySelector('button');
      button.disabled = true;
      try {
        const { ready } = await api('PATCH', `/admin/meeting-apps/${form.dataset.app}`, { clientId: data.get('clientId'), clientSecret: data.get('clientSecret') });
        toast(ready ? 'Saved: people can connect their accounts now' : 'Saved (off until both the client ID and secret are set)');
        await loadApps();
        render();
      } catch (error) {
        button.disabled = false;
        toast(error.message);
      }
    },
  };

  // Leaving the page mid-call ends it cleanly for everyone else.
  window.addEventListener('pagehide', () => call?.av?.stop());

  return {
    load,
    ready,
    view: (route) => (route.view === 'meetings' ? meetingsView() : lobbyView()),
    // The schedule form's invitee field needs its suggestions wired up after each render.
    afterRender: () => attachInviteeField(document, () => meet.contacts || meet.list?.contacts || []),
    // A small "back to call" bar on every page while a call is minimized.
    banner: () =>
      call && call.minimized
        ? `<button class="call-return" data-click="meet-show-call">📹 In call: ${esc(call.calleeName || call.title)} · Tap to return</button>`
        : '',
    clickActions,
    changeActions,
    formActions,
    finishConnect: () => finishConnect(),
    joinCall: (meetingId, withVideo, options) => joinCall(meetingId, withVideo, options),
    setRinging: (ringing) => setRinging(ringing),
    leaveCall: () => leaveCall(),
    showCall: () => showCall(),
    currentCall: () => callInfo(),
  };
}
