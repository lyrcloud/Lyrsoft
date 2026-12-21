// Lyr Chat (lyrsoft.com/chat/): a phone-first messaging app on the same accounts and conversations as
// Lyrsoft Work's Messages. Chats, voice and video calls that ring, voice messages, message requests
// from people outside your workspaces, call history and push notifications.
//
//   #/                 chats            #/chat/<conv>   a conversation    #/requests   message requests
//   #/new              new chat (phone number, email, co-workers, your Contacts)    #/group   new group
//   #/contacts         your Lyrsoft Contacts: who's on Lyr Chat (chat or call them), and inviting the rest
//   #/calls            call history     #/settings      notifications, install, blocked people, sign out
//   #/starred          starred messages #/archived      archived chats   #/join/<code>   a group's invite link
//   #/lyrbot           Lyrbot, the AI helper pinned at the top of Chats (lyrchat-bot.js)
//   #/call/<id>        an incoming call (opened from its notification)
//   #/meet/<id>        join a group call or meeting
//
// Conversations are ConversationView (conversation.js); calls use the meeting call room (meet.js) on
// Amazon Chime. Calls ring through GET /calls/ringing while the app is open, and by Web Push
// (lyrchat-sw.js, served as /chat/sw.js) when it isn't.
import { authFetch, clearTokens, exchangeCodeForTokens, getTokens, logout, redirectToLogin } from './auth.js';
import { avatarHtml } from './avatar.js';
import { icon, ripples } from './icons.js';
import { WORK_API_BASE } from './config.js';
import { ConversationView } from './conversation.js';
import { createMeetings } from './meet.js';
import { showSignIn } from './signin.js';
import { APK_URL, inApp, isAndroid, showAndroidAppBar } from './android-app.js';
import { lyrbotAvatar, lyrbotSnippet, mountLyrbot } from './lyrchat-bot.js';
// Remembers a Lyr affiliate's ?ref= code on load; claimed for the account once signed in.
import { claimReferral } from './referral.js';
import { fromDeviceContact, parseContactsFile } from './contacts-formats.js';

const TOKENS_KEY = 'lyrcloud.auth.tokens';
const KEEP_KEY = 'lyrchat.tokens';
const POLL_LIST_MS = 6000;
const POLL_RING_MS = 3000;
const POLL_CALL_MS = 2000;
const RING_MS = 45_000;
const DROP_GRACE_MS = 25_000; // how long a one-to-one call waits for someone whose connection dropped
// The invite link carries my Lyr affiliate code once it's loaded (loadAffiliate), so people who join
// through it count as my referrals, and I earn when they buy Lyrsoft plans.
let INVITE_URL = `${location.origin}/chat/`;
let INVITE_TEXT = `Let’s chat on Lyr Chat, free messages and calls: ${INVITE_URL}`;
const AFFILIATE_DASHBOARD = 'https://www.lyrcloud.com/dash/#/affiliate';

// ------------------------------------------------------------------ helpers

const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const initial = (text) => esc(String(text || '?').trim()[0]?.toUpperCase() || '?');
const formatDateTime = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const timeOf = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (today - d < 6 * 864e5) return d.toLocaleDateString(undefined, { weekday: 'short' });
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
};
const durationText = (s) => (s == null ? '' : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`);
const digits = (phone) => String(phone || '').replace(/\D/g, '');
const looksLikeEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const looksLikePhone = (v) => /^\+?[\d\s().-]{7,}$/.test(v) && digits(v).length >= 7;
const isWide = () => window.matchMedia('(min-width: 820px)').matches;
const isIos = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

function toast(message) {
  const node = document.createElement('div');
  node.className = 'toast';
  node.setAttribute('role', 'status');
  node.textContent = message;
  document.body.append(node);
  setTimeout(() => node.remove(), 3500);
}

// Sign-in is kept on this device (Lyrsoft Work keeps it per tab), so the installed app opens signed in.
try {
  if (!sessionStorage.getItem(TOKENS_KEY) && localStorage.getItem(KEEP_KEY)) sessionStorage.setItem(TOKENS_KEY, localStorage.getItem(KEEP_KEY));
} catch {}
function keepTokens() {
  try {
    const tokens = sessionStorage.getItem(TOKENS_KEY);
    if (tokens) localStorage.setItem(KEEP_KEY, tokens);
  } catch {}
  rememberAccount();
}

// Several accounts on one device (Settings → Accounts), like Gmail: each signed-in account's tokens
// are kept here, and switching swaps them in. Only the account in use gets notifications.
const ACCOUNTS_KEY = 'lyrchat.accounts';
const ACCOUNTS_MAX = 5;
function savedAccounts() {
  try {
    const list = JSON.parse(localStorage.getItem(ACCOUNTS_KEY) || '[]');
    return Array.isArray(list) ? list.filter((a) => a?.email && a.tokens) : [];
  } catch {
    return [];
  }
}
function saveAccounts(list) {
  try {
    localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(list.slice(0, ACCOUNTS_MAX)));
  } catch {}
}
function rememberAccount() {
  let tokens = null;
  try {
    tokens = sessionStorage.getItem(TOKENS_KEY);
  } catch {}
  const email = S.me?.email;
  if (!email || !tokens) return;
  const entry = { email, name: S.me.profile?.name || S.me.name || '', tokens };
  const list = savedAccounts();
  const i = list.findIndex((a) => a.email === email);
  if (i >= 0) list[i] = entry;
  else list.push(entry);
  saveAccounts(list);
}
const forgetAccount = (email) => saveAccounts(savedAccounts().filter((a) => a.email !== email));
// Leaves the current account (its notifications stop on this device) without forgetting it.
async function leaveCurrentAccount() {
  rememberAccount();
  if (S.me) await disablePush(true).catch(() => {});
  clearTokens();
  try {
    localStorage.removeItem(KEEP_KEY);
  } catch {}
}
async function switchAccount(email) {
  const target = savedAccounts().find((a) => a.email === email);
  if (!target) return toast('That account isn’t on this device any more.');
  if (S.me?.email === email) return;
  await leaveCurrentAccount();
  sessionStorage.setItem(TOKENS_KEY, target.tokens);
  try {
    localStorage.setItem(KEEP_KEY, target.tokens);
  } catch {}
  location.replace('/chat/');
}
async function addAccount() {
  if (savedAccounts().length >= ACCOUNTS_MAX) return toast(`Up to ${ACCOUNTS_MAX} accounts. Remove one first.`);
  await leaveCurrentAccount();
  location.replace('/chat/');
}

async function api(method, path, body) {
  let response;
  try {
    response = await authFetch(path, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined }, WORK_API_BASE);
  } catch (error) {
    if (error.message === 'not_authenticated') {
      signInScreen();
      await new Promise(() => {});
    }
    throw new Error('Can’t reach Lyrsoft. Check your connection.');
  }
  keepTokens();
  const data = await response.json().catch(() => ({}));
  if (response.status === 401) {
    try {
      localStorage.removeItem(KEEP_KEY);
    } catch {}
    signInScreen();
    await new Promise(() => {});
  }
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}

// ------------------------------------------------------------------ state

const S = {
  me: null,
  list: null, // GET /chat
  calls: null, // GET /calls
  blocked: null, // GET /chat/blocked
  book: null, // GET /contacts (the address book), loaded automatically
  matches: new Map(), // contact id -> { via, email, name, conv } from GET /chat/address-book
  bookLoadedAt: 0,
  bookLimited: false,
  contactQuery: '',
  route: { view: 'chats', params: new URLSearchParams() },
  search: '',
  newQuery: '',
  notFound: null, // { to } after a phone/email that isn't on Lyrsoft
  incoming: null, // a call ringing for me
  outgoing: null, // { call, startedAt, title, timer }
  current: null, // the call I'm in: { id, convType, sawOther }
  menu: false,
  push: 'unknown', // 'granted' | 'denied' | 'default' | 'unsupported'
  installEvent: null,
  dismissedRing: new Set(),
  starred: null, // GET /chat/starred
  join: null, // GET /chat/join/<code>
};

const views = new Map();
const allConversations = () => [...(S.list?.dms || []), ...(S.list?.groups || []), ...(S.list?.channels || []), ...(S.list?.requests || [])];
const findConversation = (id) => allConversations().find((c) => c.id === id);
const getMe = () => S.me;

function parseRoute() {
  const [path, query = ''] = location.hash.replace(/^#/, '').split('?');
  const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
  const params = new URLSearchParams(query);
  if (parts[0] === 'chat' && parts[1]) return { view: 'chat', conv: parts[1], params };
  if (['calls', 'contacts', 'requests', 'new', 'group', 'settings', 'lyrbot', 'starred', 'archived'].includes(parts[0])) return { view: parts[0], params };
  if (parts[0] === 'join' && parts[1]) return { view: 'join', code: parts[1], params };
  if (parts[0] === 'official' && parts[1]) return { view: 'official', official: parts[1], params };
  if (parts[0] === 'call' && parts[1]) return { view: 'incoming', callId: parts[1], params };
  if (parts[0] === 'meet' && parts[1]) return { view: 'meet', meetingId: parts[1], params };
  return { view: 'chats', params };
}
const go = (hash) => {
  if (location.hash === hash) route();
  else location.hash = hash;
};

// ------------------------------------------------------------------ conversations and calls

function viewFor(id) {
  if (!views.has(id)) {
    views.set(id, new ConversationView({
      id, api, esc, toast, initial, getMe,
      onCall: (video) => startCall(id, video),
      onJoinMeeting: (meetingId) => joinMeeting(meetingId),
      onUpdate: (view) => {
        const listed = findConversation(id);
        const last = view.messages.at(-1);
        if (listed && last && last.createdAt !== listed.lastMessageAt) {
          Object.assign(listed, { lastMessageAt: last.createdAt, lastSnippet: last.deleted ? 'Message unsent' : last.body || (last.attachments.length ? (last.attachments.every((a) => a.type.startsWith('audio/')) ? '🎙 Voice message' : '📎 File') : ''), unread: false });
          if (!isWide() || S.route.view !== 'chat') patchList();
        }
        patchConvHead();
      },
    }));
  }
  return views.get(id);
}

const meetings = createMeetings({
  api, esc, toast, initial, formatDateTime, getMe, go,
  render: () => renderBanner(),
  dialog: null,
  chat: { viewFor },
  callRoute: false,
  onCallChange,
});

// Ringtones and message tones (lyrsoft/sounds/, made by scripts/make-lyrchat-sounds.mjs). The choice is
// kept on this device; the phone app gets it too (LyrApp.setSounds) so its notifications use it while
// Lyr Chat is closed.
const RINGTONES = [['marimba', 'Marimba'], ['classic', 'Classic'], ['bells', 'Bells'], ['harp', 'Harp'], ['pulse', 'Pulse'], ['sunrise', 'Sunrise']];
const MESSAGE_TONES = [['pop', 'Pop'], ['ding', 'Ding'], ['bubble', 'Bubble'], ['glass', 'Glass'], ['chord', 'Chord'], ['marimba', 'Marimba'], ['none', 'None (silent)']];
const sounds = {
  get(kind) {
    const list = kind === 'ring' ? RINGTONES : MESSAGE_TONES;
    let id = null;
    try {
      id = localStorage.getItem(`lc-sound-${kind}`);
    } catch {}
    return list.some(([v]) => v === id) ? id : list[0][0];
  },
  // Ringtone and message tone volume, 0..1, set in Settings.
  volume(kind) {
    let v = null;
    try {
      v = localStorage.getItem(`lc-volume-${kind}`);
    } catch {}
    const n = v === null ? NaN : Number(v);
    return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : kind === 'ring' ? 0.9 : 0.7;
  },
  setVolume(kind, value) {
    try {
      localStorage.setItem(`lc-volume-${kind}`, String(value));
    } catch {}
  },
  set(kind, id) {
    try {
      localStorage.setItem(`lc-sound-${kind}`, id);
    } catch {}
    Native?.LyrApp?.setSounds?.({ ring: sounds.get('ring'), tone: sounds.get('tone') }).catch(() => {});
  },
};

// In the phone app (1.3.0+) sounds play natively: the ringtone at ring volume, message tones at
// notification volume and the caller's ringing inside the call, so the volume keys control them.
// Elsewhere they play through Web Audio.
let nativeSoundsReady = null;
const nativeSounds = () =>
  (nativeSoundsReady ||= Promise.resolve(Native?.LyrApp?.info?.())
    .then((info) => Boolean(info?.nativeSounds))
    .catch(() => false));
const inCall = () => Boolean(meetings.currentCall());

const ringer = (() => {
  let ctx = null;
  let timer = null;
  let source = null;
  const buffers = new Map();
  const unlock = () => {
    try {
      ctx ??= new (window.AudioContext || window.webkitAudioContext)();
      if (ctx.state === 'suspended') ctx.resume();
    } catch {}
  };
  for (const type of ['pointerdown', 'keydown', 'touchstart']) addEventListener(type, unlock, { passive: true });
  const load = (file) => {
    if (!buffers.has(file)) {
      buffers.set(file, fetch(`/sounds/${file}.wav`).then((r) => r.arrayBuffer()).then((b) => ctx.decodeAudioData(b)).catch(() => {
        buffers.delete(file);
        return null;
      }));
    }
    return buffers.get(file);
  };
  // Plays a sound file; resolves false if it couldn't (no audio yet, or the file didn't load).
  const play = async (file, { loop = false, volume = 0.9 } = {}) => {
    if (!ctx || ctx.state !== 'running') return false;
    const buffer = await load(file);
    if (!buffer) return false;
    const gain = ctx.createGain();
    gain.gain.value = volume;
    gain.connect(ctx.destination);
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    node.loop = loop;
    node.connect(gain);
    node.start();
    return node;
  };
  const tone = (freqs, seconds, level = 0.16) => {
    if (!ctx || ctx.state !== 'running') return;
    const t = ctx.currentTime;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0, t);
    gain.gain.linearRampToValueAtTime(level, t + 0.03);
    gain.gain.setValueAtTime(level, t + seconds - 0.06);
    gain.gain.linearRampToValueAtTime(0, t + seconds);
    gain.connect(ctx.destination);
    for (const f of freqs) {
      const osc = ctx.createOscillator();
      osc.frequency.value = f;
      osc.connect(gain);
      osc.start(t);
      osc.stop(t + seconds);
    }
  };
  let session = 0;
  const stop = () => {
    session++;
    clearInterval(timer);
    timer = null;
    try {
      source?.stop();
    } catch {}
    source = null;
    navigator.vibrate?.(0);
    nativeSounds().then((yes) => yes && Native.LyrApp.stopSound().catch(() => {}));
  };
  return {
    // Incoming: the chosen ringtone on a loop, with a buzz every 2.5 s.
    async ring() {
      stop();
      // In the background the phone app's own call notification rings (LyrMessagingService).
      if (Native && document.hidden && S.push === 'granted') return;
      const mine = session;
      // Already in a call: a soft call-waiting beep instead of the ringtone.
      if (inCall()) {
        const beep = () => tone([440], 0.25, 0.06);
        beep();
        timer = setInterval(beep, 3000);
        return;
      }
      navigator.vibrate?.([400, 200, 400]);
      timer = setInterval(() => navigator.vibrate?.([400, 200, 400]), 2500);
      if (await nativeSounds()) {
        if (mine === session) Native.LyrApp.playSound({ kind: 'ring', name: `ring_${sounds.get('ring')}`, volume: sounds.volume('ring') }).catch(() => {});
        return;
      }
      const node = await play(`ring_${sounds.get('ring')}`, { loop: true, volume: sounds.volume('ring') });
      if (mine !== session) {
        if (node) node.stop();
        return;
      }
      if (node) source = node;
      else {
        // The file isn't there: two quick trills instead.
        const once = () => {
          tone([880, 1320], 0.35);
          setTimeout(() => tone([880, 1320], 0.35), 480);
        };
        once();
        clearInterval(timer);
        timer = setInterval(() => {
          once();
          navigator.vibrate?.([400, 200, 400]);
        }, 2500);
      }
    },
    // Outgoing: the long "ringing" tone the caller hears.
    async back(video = false) {
      stop();
      const mine = session;
      if (await nativeSounds()) {
        if (mine === session) Native.LyrApp.ringback({ on: true, video }).catch(() => {});
        return;
      }
      if (mine !== session) return;
      const once = () => tone([440, 480], 1.4);
      once();
      timer = setInterval(once, 4000);
    },
    // A new message arrived while Lyr Chat is open.
    message() {
      const id = sounds.get('tone');
      // In the background the notification makes the sound instead.
      // No tones or buzzing during a call: they'd sound over the person you're talking to.
      if (id === 'none' || source || document.hidden || inCall()) return;
      navigator.vibrate?.(120);
      nativeSounds().then((yes) => {
        if (yes) Native.LyrApp.playSound({ kind: 'tone', name: `tone_${id}`, volume: sounds.volume('tone') }).catch(() => {});
        else play(`tone_${id}`, { volume: sounds.volume('tone') });
      });
    },
    // Settings: hear a sound once.
    async preview(kind, id) {
      stop();
      unlock();
      if (id === 'none') return;
      if (await nativeSounds()) {
        Native.LyrApp.playSound({ kind: 'tone', name: `${kind === 'ring' ? 'ring' : 'tone'}_${id}`, volume: sounds.volume(kind) }).catch(() => {});
        return;
      }
      const node = await play(`${kind === 'ring' ? 'ring' : 'tone'}_${id}`, { volume: sounds.volume(kind) });
      if (node && kind === 'ring') {
        source = node;
        node.onended = () => source === node && (source = null);
      }
    },
    stop,
  };
})();

async function startCall(conv, video) {
  if (meetings.currentCall()) return toast('You’re already in a call.');
  const listed = findConversation(conv);
  try {
    const { call } = await api('POST', '/calls', { conv, video });
    const title = listed?.title || call.title;
    S.outgoing = { call, startedAt: Date.now(), title, timer: setInterval(watchOutgoing, POLL_CALL_MS) };
    S.current = { id: call.id, convType: call.convType, sawOther: false };
    ringer.back(video);
    renderCalling();
    await meetings.joinCall(call.meetingId, video, { title, calleeName: call.convType === 'dm' ? title : null, ringing: true });
  } catch (error) {
    stopOutgoing();
    toast(error.message);
  }
}

async function watchOutgoing() {
  const out = S.outgoing;
  if (!out) return;
  try {
    const { call } = await api('GET', `/calls/${encodeURIComponent(out.call.id)}`);
    if (S.outgoing !== out) return;
    if (call.answered) return answeredOutgoing();
    if (call.status === 'declined') {
      toast(`${out.title} declined the call.`);
      stopOutgoing();
      return meetings.leaveCall();
    }
    if (Date.now() - out.startedAt > RING_MS) {
      toast('No answer.');
      stopOutgoing();
      return meetings.leaveCall();
    }
  } catch {}
}

function answeredOutgoing() {
  stopOutgoing();
  meetings.setRinging(false);
}

function stopOutgoing() {
  if (S.outgoing) clearInterval(S.outgoing.timer);
  S.outgoing = null;
  ringer.stop();
  renderCalling();
}

// The call room tells us when people come and go, and when the call is over.
function onCallChange(info, endedMeetingId) {
  if (info) {
    if (info.people > 1 && S.current) S.current.sawOther = true;
    if (info.people > 1 && S.outgoing) answeredOutgoing();
    const cur = S.current;
    // A one-to-one call is over when the other person hangs up. Their connection can also drop for a
    // moment (a tunnel, switching Wi-Fi to data): then we wait for them to come back, and end only if
    // the server says they hung up, or they stay away.
    if (cur?.convType === 'dm' && cur.sawOther && info.people <= 1 && !info.reconnecting) {
      if (!cur.dropTimer) {
        const endNow = () => {
          if (S.current !== cur) return;
          clearTimeout(cur.dropTimer);
          toast('Call ended.');
          meetings.leaveCall();
        };
        cur.dropTimer = setTimeout(endNow, DROP_GRACE_MS);
        api('GET', `/calls/${encodeURIComponent(cur.id)}`)
          .then(({ call }) => ['ended', 'missed', 'declined'].includes(call.status) && endNow())
          .catch(() => {});
      }
    } else if (cur?.dropTimer && info.people > 1) {
      clearTimeout(cur.dropTimer);
      cur.dropTimer = null;
    }
    return renderBanner();
  }
  const current = S.current;
  if (current?.dropTimer) clearTimeout(current.dropTimer);
  S.current = null;
  stopOutgoing();
  if (current) api('POST', `/calls/${encodeURIComponent(current.id)}/end`).catch(() => {}).finally(() => S.route.view === 'calls' && loadCalls());
  renderBanner();
  void endedMeetingId;
}

async function answer(call, video) {
  ringer.stop();
  S.incoming = null;
  renderRing();
  try {
    await api('POST', `/calls/${encodeURIComponent(call.id)}/answer`);
    S.current = { id: call.id, convType: call.convType, sawOther: false };
    await meetings.joinCall(call.meetingId, video, { title: call.convType === 'group' ? call.title : call.from, calleeName: call.convType === 'group' ? null : call.from });
    if (call.conv && isWide()) go(`#/chat/${encodeURIComponent(call.conv)}`);
  } catch (error) {
    toast(error.message);
  }
}

async function decline(call) {
  ringer.stop();
  S.incoming = null;
  S.dismissedRing.add(call.id);
  renderRing();
  await api('POST', `/calls/${encodeURIComponent(call.id)}/decline`).catch(() => {});
}

async function pollRinging() {
  if (!S.me || document.hidden) return;
  try {
    const { calls } = await api('GET', '/calls/ringing');
    const ringing = calls.find((c) => !S.dismissedRing.has(c.id) && c.id !== S.current?.id);
    if (S.incoming && !calls.some((c) => c.id === S.incoming.id)) {
      toast(`Missed call from ${S.incoming.from}`);
      S.incoming = null;
      ringer.stop();
      renderRing();
      refreshList();
    }
    if (ringing && S.incoming?.id !== ringing.id) {
      S.incoming = ringing;
      // Inside Lyrsoft Work, bring Lyr Chat into view.
      if (window.parent !== window) window.parent.postMessage({ type: 'lyrchat-ring' }, location.origin);
      ringer.ring();
      renderRing();
    }
  } catch {}
}

async function joinMeeting(meetingId) {
  if (meetings.currentCall()?.meetingId === meetingId) return meetings.showCall();
  try {
    await meetings.joinCall(meetingId, false);
  } catch (error) {
    toast(error.message);
  }
}

// ------------------------------------------------------------------ data

async function refreshList() {
  try {
    const before = S.list ? S.list.unreadCount + (S.list.requestCount || 0) : null;
    S.list = await api('GET', '/chat');
    patchList();
    patchConvHead();
    const unread = S.list.unreadCount + (S.list.requestCount || 0);
    if (before !== null && unread > before) ringer.message();
    document.title = unread ? `(${unread}) Lyr Chat` : 'Lyr Chat';
    navigator.setAppBadge?.(unread).catch?.(() => {});
  } catch {}
}

async function loadCalls() {
  try {
    S.calls = (await api('GET', '/calls')).calls;
    if (S.route.view === 'calls') renderSide();
  } catch (error) {
    toast(error.message);
  }
}

async function loadBlocked() {
  try {
    S.blocked = (await api('GET', '/chat/blocked')).blocked;
    if (S.route.view === 'settings') renderSide();
  } catch {}
}

// People I can add to a group: co-workers and people I already chat with.
function people() {
  const map = new Map((S.list?.contacts || []).map((c) => [c.email, c]));
  for (const dm of S.list?.dms || []) if (dm.with && dm.request === 'none' && !map.has(dm.with)) map.set(dm.with, { email: dm.with, name: dm.title });
  return [...map.values()].sort((a, b) => (a.name || a.email).localeCompare(b.name || b.email));
}

async function openDm(target) {
  const to = String(target || '').trim();
  if (!to) return;
  const body = looksLikeEmail(to) ? { email: to.toLowerCase() } : looksLikePhone(to) ? { phone: to } : null;
  if (!body) return toast('Enter a phone number with its country code (+…) or an email address.');
  try {
    const dm = await api('POST', '/chat/dm', body);
    S.notFound = null;
    await refreshList();
    go(`#/chat/${encodeURIComponent(dm.id)}`);
  } catch (error) {
    if (/no lyrsoft account|verified that number/i.test(error.message)) {
      S.notFound = { to, phone: body.phone || null, email: body.email || null };
      renderSide();
    } else toast(error.message);
  }
}

// ------------------------------------------------------------------ the phone app (Capacitor, mobile/)
// The Android (and later iOS) app loads this page. Google won't sign in inside an app's web view, so
// Google sign-in opens in the phone's browser and comes back on com.lyrsoft.lyrchat://signin with a
// code that only this app (holding the PKCE verifier) can exchange. Push uses Firebase Cloud Messaging
// once the app was built with Firebase (LyrApp.info().firebase); until then calls ring while it's open.

const Native = window.Capacitor?.isNativePlatform?.() ? window.Capacitor.Plugins : null;
const APP_REDIRECT = 'com.lyrsoft.lyrchat://signin';

if (Native?.Browser && Native?.App) {
  window.lyrNativeSignIn = () => redirectToLogin('/chat/', 'google', { redirectUri: APP_REDIRECT, open: (url) => Native.Browser.open({ url, presentationStyle: 'popover' }) });
  Native.App.addListener('appUrlOpen', async ({ url }) => {
    if (!String(url).startsWith(APP_REDIRECT)) return;
    Native.Browser.close().catch(() => {});
    const code = new URL(url).searchParams.get('code');
    if (!code) return toast('Sign-in was cancelled.');
    try {
      await exchangeCodeForTokens(code, APP_REDIRECT);
      keepTokens();
      location.replace('/chat/');
    } catch {
      toast('Google sign-in didn’t finish. Please try again.');
    }
  });
}

let nativeToken = null;
async function enableNativePush(ask) {
  const P = Native?.PushNotifications;
  const info = await Native?.LyrApp?.info?.().catch(() => null);
  if (!P || !info?.firebase) {
    S.push = 'native-later';
    return;
  }
  let { receive } = await P.checkPermissions();
  if (receive === 'prompt' || receive === 'prompt-with-rationale') receive = ask || !nativeToken ? (await P.requestPermissions()).receive : receive;
  S.push = receive === 'granted' ? 'granted' : receive === 'denied' ? 'denied' : 'default';
  if (receive !== 'granted') return;
  // The app makes its own notification channels (one per ringtone and message tone) and shows calls
  // full screen with the chosen ringtone, so it only needs to know the choice.
  Native.LyrApp?.setSounds?.({ ring: sounds.get('ring'), tone: sounds.get('tone') }).catch(() => {});
  if (!enableNativePush.listening) {
    enableNativePush.listening = true;
    P.addListener('registration', async ({ value }) => {
      nativeToken = value;
      await api('POST', '/push/native', { token: value, platform: window.Capacitor.getPlatform() }).catch(() => {});
    });
    // A push while the app is open: ring or refresh straight away.
    P.addListener('pushNotificationReceived', (n) => {
      const data = n.data || {};
      if (data.type === 'call' || data.type === 'call-end') pollRinging();
      if (data.type === 'message') refreshList();
    });
    P.addListener('pushNotificationActionPerformed', ({ notification }) => {
      const url = notification?.data?.url;
      if (url) location.hash = new URL(url, location.origin).hash;
    });
  }
  await P.register();
}

// ------------------------------------------------------------------ push notifications

const b64ToBytes = (b64) => {
  const s = atob(b64.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
};

async function swRegistration() {
  if (!('serviceWorker' in navigator)) return null;
  try {
    return await navigator.serviceWorker.register('/chat/sw.js', { scope: '/chat/' });
  } catch {
    return null;
  }
}

async function enablePush(ask) {
  if (Native) return enableNativePush(ask);
  if (!('PushManager' in window) || !('Notification' in window)) {
    S.push = 'unsupported';
    return;
  }
  const reg = await swRegistration();
  if (!reg) {
    S.push = 'unsupported';
    return;
  }
  let permission = Notification.permission;
  if (permission === 'default' && ask) permission = await Notification.requestPermission();
  S.push = permission;
  if (permission !== 'granted') return;
  try {
    const { publicKey } = await api('GET', '/push/key');
    if (!publicKey) return;
    await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    const key = sub?.options?.applicationServerKey;
    if (sub && key && btoa(String.fromCharCode(...new Uint8Array(key))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') !== publicKey) {
      await sub.unsubscribe();
      sub = null;
    }
    sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(publicKey) });
    await api('POST', '/push/subscribe', { subscription: sub.toJSON() });
    if (ask) toast('Notifications are on for this device.');
  } catch (error) {
    if (ask) toast(`Couldn’t turn on notifications: ${error.message}`);
  }
}

async function disablePush(quiet = false) {
  if (Native) {
    if (nativeToken) await api('POST', '/push/unsubscribe', { token: nativeToken }).catch(() => {});
    await Native.PushNotifications?.unregister?.().catch(() => {});
    S.push = 'off';
    return;
  }
  const reg = await swRegistration();
  const sub = await reg?.pushManager.getSubscription();
  if (sub) {
    await api('POST', '/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {});
    await sub.unsubscribe().catch(() => {});
  }
  S.push = 'off';
  if (!quiet) toast('Notifications are off for this device.');
}

// ------------------------------------------------------------------ rendering

const app = document.getElementById('app');

function shell() {
  if (app.querySelector('.lc')) return;
  app.innerHTML = `
    <div class="lc">
      <aside class="lc-side"></aside>
      <main class="lc-main"></main>
    </div>
    <div class="lc-banner" hidden></div>
    <div class="lc-calling" hidden></div>
    <div class="lc-ring" hidden></div>`;
}

function render() {
  shell();
  const { view } = S.route;
  app.querySelector('.lc').classList.toggle('show-main', ['chat', 'meet', 'lyrbot', 'join'].includes(view));
  renderSide();
  renderMain();
  renderBanner();
  renderCalling();
  renderRing();
}

const tabs = () => {
  const unread = (S.list?.unreadCount || 0) + (S.list?.requestCount || 0);
  const v = S.route.view;
  const tab = (hash, ico, label, on, badge = '') => `<a class="lc-tab${on ? ' on' : ''}" href="${hash}"><span class="lc-tab-ico">${ico}</span>${label}${badge}</a>`;
  return `<nav class="lc-tabs">
    ${S.me?.mailboxCount ? `<a class="lc-tab" href="/app/#/mail" title="Your team’s mailboxes in Lyrsoft Mail"><span class="lc-tab-ico">${icon('mail')}</span>Mail</a>` : ''}
    ${tab('#/', icon('chat'), 'Chats', ['chats', 'chat', 'requests', 'new', 'group', 'lyrbot', 'starred', 'archived', 'join'].includes(v), unread ? `<b class="lc-badge">${unread}</b>` : '')}
    ${tab('#/contacts', icon('user'), 'Contacts', v === 'contacts', S.matches.size ? `<b class="lc-badge soft">${S.matches.size}</b>` : '')}
    ${tab('#/calls', icon('phone'), 'Calls', v === 'calls')}
    ${tab('#/settings', icon('settings'), 'Settings', v === 'settings')}
  </nav>`;
};

function sideHead(title, actions = '', back = '') {
  return `<header class="lc-head">${back ? `<a class="lc-icon" href="${back}" aria-label="Back">${icon('back')}</a>` : ''}<h1>${title}</h1><div class="lc-head-actions">${actions}</div></header>`;
}

function renderSide() {
  const side = app.querySelector('.lc-side');
  if (!side) return;
  const v = S.route.view;
  const body = { calls: callsHtml, contacts: contactsHtml, settings: settingsHtml, requests: requestsHtml, new: newChatHtml, group: newGroupHtml, starred: starredHtml, archived: archivedHtml, official: officialInboxHtml }[v] || chatsHtml;
  side.innerHTML = body() + tabs();
}

// Official accounts (one per Lyr project) wear a verified mark, like a verified business on WhatsApp.
const VERIFIED = '<i class="lc-verified" title="Official account" aria-label="Official account"><svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="m12 1.5 2.6 1.9 3.2-.1 1 3 2.6 1.9-1 3.1 1 3.1-2.6 1.9-1 3-3.2-.1L12 22.5l-2.6-1.9-3.2.1-1-3-2.6-1.9 1-3.1-1-3.1 2.6-1.9 1-3 3.2.1z"/><path d="m8 12.2 2.7 2.7L16.2 9.4" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg></i>';
const officialById = (id) => (S.official || []).find((a) => a.id === id) || null;
// An official account's picture: its project logo (falls back to the initial until the list loads).
const officialAvatar = (name, id) => {
  const a = officialById(id);
  return a?.logo
    ? `<span class="avatar lc-av lc-official-av has-logo" aria-hidden="true"><img src="${esc(a.logo)}" alt="" loading="lazy" /></span>`
    : `<span class="avatar lc-av lc-official-av" aria-hidden="true">${initial(name)}</span>`;
};
// The team's side of an official chat: the visitor's picture with the project's logo in the corner.
const officialCorner = (id) => {
  const a = officialById(id);
  return a?.logo ? `<img class="lc-av-corner" src="${esc(a.logo)}" alt="" title="${esc(a.name)}" />` : '';
};

function convRow(c) {
  const icon = c.type === 'group' ? '👥' : c.type === 'ws' ? '🏢' : '';
  const name = c.title || 'Chat';
  const visitorSide = c.official && c.request !== 'incoming' && !c.with;
  const avatar = icon ? `<span class="avatar lc-av group" aria-hidden="true">${icon}</span>` : visitorSide ? officialAvatar(name, c.official) : `${avatarHtml({ name }, 'avatar lc-av')}${c.official ? officialCorner(c.official) : ''}`;
  const active = c.type === 'dm' && c.activeAt && Date.now() - Date.parse(c.activeAt) < 2 * 60_000;
  const current = S.route.conv === c.id;
  return `<a class="lc-row${c.unread ? ' unread' : ''}${current ? ' current' : ''}" href="#/chat/${encodeURIComponent(c.id)}" data-conv-row="${esc(c.id)}">
    <span class="lc-av-wrap">${avatar}${active ? '<i class="lc-online" title="Active now"></i>' : ''}</span>
    <span class="lc-row-main"><b>${esc(name)}${visitorSide ? VERIFIED : ''}</b><small>${c.request === 'outgoing' && !c.official ? '⏳ Request sent · ' : ''}${c.blocked ? '🚫 Blocked · ' : ''}${esc(c.lastSnippet || (c.type === 'ws' ? 'Team channel' : 'No messages yet'))}</small></span>
    <span class="lc-row-side"><small>${esc(timeOf(c.lastMessageAt))}</small><span class="lc-row-flags">${c.muted ? '<i class="lc-flag" title="Muted" aria-label="Muted">🔕</i>' : ''}${c.pinned ? '<i class="lc-flag" title="Pinned" aria-label="Pinned">📌</i>' : ''}${c.unread ? `<i class="lc-dot${c.muted ? ' soft' : ''}" aria-label="Unread"></i>` : ''}</span></span>
  </a>`;
}

function chatsListHtml() {
  if (!S.list) return '<p class="loading">Loading…</p>';
  const q = S.search.trim().toLowerCase();
  const all = [...S.list.dms, ...S.list.groups, ...S.list.channels];
  // Archived chats wait under Archived (search still finds them); pinned ones stay on top.
  const rows = all
    .filter((c) => (q ? (c.title || '').toLowerCase().includes(q) || (c.lastSnippet || '').toLowerCase().includes(q) : !c.archived))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || String(b.lastMessageAt || '').localeCompare(String(a.lastMessageAt || '')));
  const archived = all.filter((c) => c.archived);
  const archivedRow = archived.length && !q ? `<a class="lc-row lc-archived-row" href="#/archived"><span class="avatar lc-av group" aria-hidden="true">🗄</span><span class="lc-row-main"><b>Archived</b><small>${archived.length} chat${archived.length === 1 ? '' : 's'}</small></span><span class="lc-row-side">${archived.some((c) => c.unread) ? `<b class="lc-badge soft">${archived.filter((c) => c.unread).length}</b>` : ''}</span></a>` : '';
  const requests = S.list.requestCount ? `<a class="lc-row lc-requests" href="#/requests"><span class="avatar lc-av group" aria-hidden="true">✉</span><span class="lc-row-main"><b>Message requests</b><small>${S.list.requestCount} ${S.list.requestCount === 1 ? 'person wants' : 'people want'} to chat with you</small></span><span class="lc-row-side"><b class="lc-badge">${S.list.requestCount}</b></span></a>` : '';
  const pushHint = S.push === 'default' || (!Native && isIos() && !standalone() && S.push === 'unsupported')
    ? `<div class="lc-hint">${!Native && isIos() && !standalone() ? '📲 To get calls and messages when the app is closed, tap <b>Share → Add to Home Screen</b>, then open Lyr Chat from there.' : `🔔 Get calls and messages even when the app is closed. <button class="btn small primary" data-act="push-on">Turn on</button>`}</div>`
    : '';
  const onChat = S.matches.size && rows.length < 3 && !q
    ? `<a class="lc-row lc-requests" href="#/contacts"><span class="avatar lc-av group" aria-hidden="true">👤</span><span class="lc-row-main"><b>${S.matches.size} of your contacts ${S.matches.size === 1 ? 'is' : 'are'} on Lyr Chat</b><small>Say hello or give them a call</small></span></a>`
    : '';
  const bot = !q || 'lyrbot ai help'.includes(q)
    ? `<a class="lc-row lc-bot-row${S.route.view === 'lyrbot' ? ' current' : ''}" href="#/lyrbot">${lyrbotAvatar()}<span class="lc-row-main"><b>Lyrbot <span class="lc-bot-tag">AI</span></b><small>${esc(lyrbotSnippet())}</small></span></a>`
    : '';
  return `${pushHint}${officialStripHtml(q)}${requests}${archivedRow}${bot}${onChat}${rows.map(convRow).join('') || `<div class="lc-empty"><p>${q ? 'No chats match.' : 'No chats yet.'}</p><a class="btn primary" href="#/new">Start a chat</a></div>`}`;
}

function archivedHtml() {
  const rows = [...(S.list?.dms || []), ...(S.list?.groups || []), ...(S.list?.channels || [])].filter((c) => c.archived).sort((a, b) => String(b.lastMessageAt || '').localeCompare(String(a.lastMessageAt || '')));
  return `${sideHead('Archived', '', '#/')}
    <p class="lc-note">Archived chats stay here when new messages arrive. Unarchive one from its ⋮ menu.</p>
    <div class="lc-list">${rows.map(convRow).join('') || '<div class="lc-empty"><p>No archived chats.</p></div>'}</div>`;
}

function starredHtml() {
  const rows = S.starred;
  return `${sideHead('Starred messages', '', '#/settings')}
    <div class="lc-list">${rows === null ? '<p class="loading">Loading…</p>' : rows.map((r) => `<a class="lc-row lc-starred" href="#/chat/${encodeURIComponent(r.conv)}?m=${encodeURIComponent(r.id)}">
      <span class="avatar lc-av group" aria-hidden="true">★</span>
      <span class="lc-row-main"><b>${esc(r.authorName || '')} <span class="muted">· ${esc(r.title)}</span></b><small>${esc(r.snippet || 'Message')}</small></span>
      <span class="lc-row-side"><small>${esc(timeOf(r.at))}</small></span></a>`).join('') || '<div class="lc-empty"><p>No starred messages.</p><p class="lc-note">Tap ⋯ on a message and choose ★ Star to find it here later.</p></div>'}</div>`;
}

async function loadStarred() {
  try {
    S.starred = (await api('GET', '/chat/starred')).starred;
  } catch (error) {
    S.starred = [];
    toast(error.message);
  }
  if (S.route.view === 'starred') renderSide();
}

function chatsHtml() {
  return `${sideHead('Lyr Chat', `<a class="lc-icon" href="#/starred" title="Starred messages" aria-label="Starred messages">★</a><a class="lc-icon" href="#/group" title="New group" aria-label="New group">${icon('users')}</a><a class="lc-icon" href="#/new" title="New chat" aria-label="New chat">${icon('edit')}</a>`)}
    <div class="lc-search"><input type="search" placeholder="Search chats" value="${esc(S.search)}" data-input="search" aria-label="Search chats" /></div>
    <div class="lc-list">${chatsListHtml()}</div>
    <a class="lc-fab" href="#/new" aria-label="New chat">${icon('edit')}</a>`;
}

function patchList() {
  const list = app.querySelector('.lc-list');
  if (list && ['chats', 'chat', 'lyrbot', 'join'].includes(S.route.view)) list.innerHTML = chatsListHtml();
  else if (['requests', 'archived', 'official'].includes(S.route.view)) renderSide();
  const tabsNode = app.querySelector('.lc-tabs');
  if (tabsNode) tabsNode.outerHTML = tabs();
}

function requestsHtml() {
  const rows = S.list?.requests || [];
  return `${sideHead('Message requests', '', '#/')}
    <p class="lc-note">People outside your workspaces. They won’t know you’ve seen their message until you accept or reply.</p>
    <div class="lc-list">${rows.map(convRow).join('') || '<div class="lc-empty"><p>No message requests.</p></div>'}</div>`;
}

function newChatHtml() {
  const q = S.newQuery.trim().toLowerCase();
  const match = (p) => !q || (p.name || '').toLowerCase().includes(q) || (p.email || '').toLowerCase().includes(q);
  const coworkers = (S.list?.contacts || []).filter(match);
  const book = onLyrChat().filter((c) => contactMatches(c, q));
  const nf = S.notFound;
  const inviteRow = nf ? `
    <div class="lc-invite">
      <p><b>${esc(nf.to)}</b> isn’t on Lyr Chat yet${nf.phone ? ' (or hasn’t verified that number)' : ''}. Invite them:</p>
      <div class="lc-invite-buttons">
        ${nf.phone ? `<a class="btn" href="https://wa.me/${digits(nf.phone)}?text=${encodeURIComponent(INVITE_TEXT)}" target="_blank" rel="noopener">🟢 WhatsApp</a><a class="btn" href="sms:${esc(nf.phone.replace(/[^\d+]/g, ''))}?&body=${encodeURIComponent(INVITE_TEXT)}">💬 SMS</a>` : ''}
        ${(S.book || []).some((c) => (nf.phone && c.phones.some((x) => sameNumber(x.value, nf.phone))) || (nf.email && c.emails.some((x) => x.value === nf.email.toLowerCase()))) ? '' : `<button class="btn" data-act="add-contact" data-phone="${esc(nf.phone || '')}" data-email="${esc(nf.email || '')}">＋ Save contact</button>`}
        ${nf.email ? `<a class="btn" href="mailto:${esc(nf.email)}?subject=${encodeURIComponent('Chat with me on Lyr Chat')}&body=${encodeURIComponent(INVITE_TEXT)}">✉ Email</a>` : ''}
        <button class="btn" data-act="share-invite">↗ Share link</button>
      </div>
    </div>` : '';
  return `${sideHead('New chat', '', '#/')}
    <form class="lc-new" data-form="new-chat">
      <input name="to" placeholder="Phone number (+…) or email" autocomplete="off" value="${esc(S.newQuery)}" data-input="new-query" aria-label="Phone number or email" />
      <button class="btn primary">Chat</button>
    </form>
    <p class="lc-note">Anyone on Lyrsoft: by email, or by the mobile number they verified. People outside your workspaces get a message request first.</p>
    ${inviteRow}
    <a class="lc-row" href="#/group"><span class="avatar lc-av group" aria-hidden="true">👥</span><span class="lc-row-main"><b>New group</b><small>Chat and call with several people</small></span></a>
    <div class="lc-list">
      ${officialHtml(q)}
      ${coworkers.length ? `<h2 class="lc-section">People you work with</h2>${coworkers.map((p) => `<button class="lc-row" data-act="dm" data-to="${esc(p.email)}">${avatarHtml(p, 'avatar lc-av')}<span class="lc-row-main"><b>${esc(p.name || p.email)}</b><small>${esc(p.email)}</small></span></button>`).join('')}` : ''}
      <h2 class="lc-section">Your contacts on Lyr Chat</h2>
      ${S.book === null ? '<p class="loading">Loading your contacts…</p>' : book.length ? book.slice(0, 300).map(contactRow).join('') : `<p class="lc-note">${S.matches.size ? 'No contacts match.' : 'None of your contacts are on Lyr Chat yet.'} <a href="#/contacts">All contacts</a></p>`}
    </div>`;
}

// Official accounts: chat with any Lyr project's team. The list comes from GET /chat/official.
function officialHtml(q = '') {
  const list = (S.official || []).filter((a) => !q || a.name.toLowerCase().includes(q) || a.about.toLowerCase().includes(q));
  if (!list.length) return '';
  return `<h2 class="lc-section">Official accounts</h2>${list
    .map((a) => `<a class="lc-row" href="#/new?to=support&site=${encodeURIComponent(a.id)}">${officialAvatar(a.name, a.id)}<span class="lc-row-main"><b>${esc(a.name)}${VERIFIED}</b><small>${esc(a.about)}</small></span></a>`)
    .join('')}`;
}

async function loadOfficial() {
  try {
    S.official = (await api('GET', '/chat/official')).accounts;
    if (['new', 'official'].includes(S.route.view)) renderSide();
    else patchList();
    patchConvHead();
  } catch {}
}

// Chats with one official account. Visitors have at most one; the team has one per visitor.
const officialChats = (id) => [...(S.list?.requests || []), ...(S.list?.dms || [])].filter((c) => c.official === id);

// The official accounts, as a row of logos at the top of Chats (like WhatsApp's status row). For
// visitors a logo opens that project's chat (starting it the first time); for the team (who answer
// the official accounts) it opens that project's inbox, with a count of unread chats.
function officialStripHtml(q) {
  const list = (S.official || []).filter((a) => !q || a.name.toLowerCase().includes(q));
  if (!list.length || !S.list) return '';
  const inbox = S.list.officialInbox;
  const items = list.map((a) => {
    const chats = officialChats(a.id);
    const mine = inbox ? null : chats.find((c) => !c.with);
    const unread = inbox ? chats.filter((c) => c.unread || c.request === 'incoming').length : mine?.unread ? 1 : 0;
    const href = inbox ? `#/official/${encodeURIComponent(a.id)}` : mine ? `#/chat/${encodeURIComponent(mine.id)}` : `#/new?to=support&site=${encodeURIComponent(a.id)}`;
    const title = inbox ? `${a.name}: ${chats.length} chat${chats.length === 1 ? '' : 's'}` : `Chat with the official ${a.name} account`;
    return `<a class="lc-strip-item" href="${href}" title="${esc(title)}"><span class="lc-strip-logo">${a.logo ? `<img src="${esc(a.logo)}" alt="" />` : initial(a.name)}${unread ? `<b class="lc-badge">${unread}</b>` : ''}</span><small>${esc(a.name)}</small></a>`;
  });
  return `<div class="lc-official-strip"><h2 class="lc-section">${inbox ? 'Official inboxes' : 'Official accounts'}</h2><div class="lc-strip">${items.join('')}</div></div>`;
}

// #/official/<id> (the team): every visitor's chat with that project's official account.
function officialInboxHtml() {
  const a = officialById(S.route.official);
  const rows = officialChats(S.route.official).sort((x, y) => String(y.lastMessageAt || '').localeCompare(String(x.lastMessageAt || '')));
  return `${sideHead(a ? a.name : 'Official account', '', '#/')}
    <div class="lc-official-head">${a ? officialAvatar(a.name, a.id) : ''}<div><b>${esc(a?.name || '')}${VERIFIED}</b><small>${esc(a?.about || '')}</small></div></div>
    <p class="lc-note">People who wrote to the official ${esc(a?.name || '')} account. They see your replies as ${esc(a?.name || 'the official account')}, never your name or email.</p>
    <div class="lc-list">${rows.map(convRow).join('') || '<div class="lc-empty"><p>No chats with this account yet.</p></div>'}</div>`;
}

// My Lyr affiliate code (Lyrcloud's account API): the invite link and Settings → Invite & earn use it.
async function loadAffiliate() {
  try {
    const res = await authFetch('/affiliate');
    const data = res.ok ? await res.json() : null;
    if (!data?.code) throw new Error('no code');
    S.affiliate = { code: data.code, joined: data.referrals?.count || 0, available: data.balances?.available ?? null, currency: data.currency || 'USD' };
    INVITE_URL = `${location.origin}/chat/?ref=${encodeURIComponent(data.code)}`;
    INVITE_TEXT = `Let’s chat on Lyr Chat, free messages and calls: ${INVITE_URL}`;
    if (S.route.view === 'settings') renderSide();
  } catch {
    // The account API isn't reachable right now: the plain invite link still works.
    S.affiliate = { code: null };
    if (S.route.view === 'settings') renderSide();
  }
}

function affiliateHtml() {
  const a = S.affiliate;
  if (!a) return '<section class="lc-card"><h2>Invite &amp; earn</h2><p class="muted">Loading your invite link…</p></section>';
  if (!a.code) {
    return `<section class="lc-card lc-affiliate"><h2>Invite friends</h2><div class="lc-aff-link"><input readonly value="${esc(INVITE_URL)}" aria-label="Invite link" /><button class="btn small primary" data-act="aff-copy">Copy</button></div>
      <p class="muted">Your affiliate link (to earn from people you invite) couldn’t load just now. <a href="${AFFILIATE_DASHBOARD}" target="_blank" rel="noopener">Affiliate dashboard ↗</a></p></section>`;
  }
  return `<section class="lc-card lc-affiliate"><h2>Invite &amp; earn</h2>
    <p>Your Lyr Chat link. Friends who join through it count as your referrals, and you earn a commission when they buy Lyrsoft plans.</p>
    <div class="lc-aff-link"><input readonly value="${esc(INVITE_URL)}" aria-label="Your invite link" /><button class="btn small primary" data-act="aff-copy">Copy</button></div>
    <div class="lc-invite-buttons"><a class="btn small" href="https://wa.me/?text=${encodeURIComponent(INVITE_TEXT)}" target="_blank" rel="noopener">🟢 WhatsApp</a><button class="btn small" data-act="share-invite">↗ Share</button></div>
    <p class="muted">${a.joined} ${a.joined === 1 ? 'person has' : 'people have'} joined through your link · code <b>${esc(a.code)}</b> · <a href="${AFFILIATE_DASHBOARD}" target="_blank" rel="noopener">Earnings &amp; payouts ↗</a></p>
  </section>`;
}

// ---------------------------------------------------------------- Contacts tab

const contactMatches = (c, q) => !q || c.name.toLowerCase().includes(q) || c.phones.some((p) => digits(q) && digits(p.value).includes(digits(q))) || c.emails.some((e) => e.value.toLowerCase().includes(q));
const onLyrChat = () => (S.book || []).filter((c) => S.matches.has(c.id));
const reachableContact = (c) => !S.matches.has(c.id) && (c.phones.length || c.emails.length);

function contactRow(c) {
  const m = S.matches.get(c.id);
  const sub = m ? (m.via === 'email' ? m.email : `On Lyr Chat${m.name && m.name.toLowerCase() !== c.name.split(' ')[0].toLowerCase() ? ` as ${m.name}` : ''} · ${c.phones[0]?.value || ''}`) : [c.phones[0]?.value, c.emails[0]?.value].filter(Boolean).join(' · ');
  return `<div class="lc-row lc-contact">
    <button class="lc-call-open" data-act="${m ? 'chat-contact' : 'invite-contact'}" data-id="${esc(c.id)}">${avatarHtml({ name: c.name }, 'avatar lc-av')}<span class="lc-row-main"><b>${esc(c.name)}</b><small>${esc(sub)}</small></span></button>
    ${m
      ? `<button class="lc-icon" data-act="call-contact" data-id="${esc(c.id)}" data-video="0" aria-label="Voice call ${esc(c.name)}">${icon('phone')}</button><button class="lc-icon" data-act="call-contact" data-id="${esc(c.id)}" data-video="1" aria-label="Video call ${esc(c.name)}">${icon('video')}</button>`
      : `<button class="btn small" data-act="invite-contact" data-id="${esc(c.id)}">Invite</button>`}
    <button class="lc-icon" data-act="edit-contact" data-id="${esc(c.id)}" title="Edit or delete" aria-label="Edit or delete ${esc(c.name)}">${icon('edit')}</button>
  </div>`;
}

function contactsListHtml() {
  if (S.book === null) return '<p class="loading">Loading your contacts…</p>';
  if (!S.book.length) return `<div class="lc-empty"><p>Your Lyrsoft Contacts are empty.</p><p class="lc-note">Import your phone’s or Google’s contacts, and everyone who’s on Lyrsoft shows up here.</p><div class="lc-invite-buttons"><button class="btn primary" data-act="add-contact">＋ New contact</button><button class="btn" data-act="import-contacts">📇 Import contacts</button></div></div>`;
  const q = S.contactQuery.trim().toLowerCase();
  const on = onLyrChat().filter((c) => contactMatches(c, q));
  const rest = S.book.filter(reachableContact).filter((c) => contactMatches(c, q));
  return `
    <h2 class="lc-section">On Lyr Chat · ${on.length}</h2>
    ${on.map(contactRow).join('') || `<p class="lc-note">${q ? 'No one matches.' : 'None of your contacts are on Lyrsoft yet. Invite them below.'}</p>`}
    ${S.bookLimited ? '<p class="lc-note">You’ve checked a lot of numbers today; new phone numbers will be matched tomorrow.</p>' : ''}
    <h2 class="lc-section">Invite to Lyr Chat · ${rest.length}</h2>
    ${rest.slice(0, 500).map(contactRow).join('')}
    ${rest.length > 500 ? `<p class="lc-note">Showing 500 of ${rest.length}. Search to find others.</p>` : ''}`;
}

function contactsHtml() {
  return `${sideHead('Contacts', `<button class="lc-icon" data-act="import-contacts" title="Import contacts" aria-label="Import contacts">${icon('contacts')}</button><button class="lc-icon" data-act="add-contact" title="New contact" aria-label="New contact">${icon('plus')}</button>`)}
    <div class="lc-search"><input type="search" placeholder="Search contacts" value="${esc(S.contactQuery)}" data-input="contact-search" aria-label="Search contacts" /></div>
    <p class="lc-note">From your Lyrsoft Contacts. People who are on Lyrsoft (by email, or by a mobile number they verified) appear automatically.</p>
    <div class="lc-list lc-contacts">${contactsListHtml()}</div>`;
}

// The address book and who in it is on Lyr Chat: on start, then again when it's over 5 minutes old.
async function loadBook(force = false) {
  if (!force && S.book && Date.now() - S.bookLoadedAt < 5 * 60_000) return;
  S.bookLoadedAt = Date.now();
  try {
    const [book, found] = await Promise.all([api('GET', '/contacts'), api('GET', '/chat/address-book')]);
    S.book = book.contacts.sort((a, b) => a.name.localeCompare(b.name));
    S.matches = new Map(found.matches.map((m) => [m.id, m]));
    S.bookLimited = found.limited;
  } catch (error) {
    S.book ??= [];
    if (S.route.view === 'contacts') toast(error.message);
  }
  if (['contacts', 'new'].includes(S.route.view)) renderSide();
  else patchList();
}

async function dmContact(id) {
  const dm = await api('POST', '/chat/dm', { contactId: id });
  const m = S.matches.get(id);
  if (m) m.conv = dm.id;
  refreshList();
  return dm;
}

function inviteDialog(c) {
  const phone = c.phones[0]?.value;
  const email = c.emails[0]?.value;
  const node = document.createElement('dialog');
  node.className = 'dialog lc-dialog';
  node.innerHTML = `<form method="dialog"><h2>Invite ${esc(c.name)}</h2><p class="muted">${esc(c.name.split(' ')[0])} isn’t on Lyr Chat yet${phone ? ' (or hasn’t verified their number)' : ''}. Send them the link:</p>
    <div class="lc-invite-buttons">
      ${phone ? `<a class="btn" href="https://wa.me/${digits(phone).replace(/^00/, '')}?text=${encodeURIComponent(INVITE_TEXT)}" target="_blank" rel="noopener">🟢 WhatsApp</a><a class="btn" href="sms:${esc(phone.replace(/[^\d+]/g, ''))}?&body=${encodeURIComponent(INVITE_TEXT)}">💬 SMS</a>` : ''}
      ${email ? `<a class="btn" href="mailto:${esc(email)}?subject=${encodeURIComponent('Chat with me on Lyr Chat')}&body=${encodeURIComponent(INVITE_TEXT)}">✉ Email</a>` : ''}
      <button type="button" class="btn" data-act="share-invite">↗ Share</button>
    </div>
    <div class="row end"><button class="btn primary">Done</button></div></form>`;
  document.body.append(node);
  node.addEventListener('close', () => node.remove());
  node.addEventListener('click', (e) => e.target.closest('a') && setTimeout(() => node.close(), 100));
  node.showModal();
}

// Saving someone straight from Lyr Chat: a name and a mobile number (an email is optional). The number
// can be typed any way (Bangla digits, spaces, dashes, pasted from WhatsApp); the API tidies it.
const DIGIT_ZEROS = [0x660, 0x6f0, 0x966, 0x9e6, 0xff10]; // Arabic-Indic, Persian, Devanagari, Bangla, full-width
const asciiDigits = (v) => String(v || '').replace(/[٠-٩۰-۹०-९০-৯０-９]/g, (d) => {
  const code = d.charCodeAt(0);
  return String(code - DIGIT_ZEROS.find((z) => code >= z && code <= z + 9));
});
const sameNumber = (a, b) => {
  const x = digits(asciiDigits(a)).slice(-9);
  return x.length >= 6 && x === digits(asciiDigits(b)).slice(-9);
};

// Given an existing contact it edits it instead (its first mobile number and email; any others it has
// are kept) and offers Delete.
function addContactDialog({ name = '', phone = '', email = '', contact: editing = null } = {}) {
  if (editing) {
    name = editing.name;
    phone = editing.phones[0]?.value || '';
    email = editing.emails[0]?.value || '';
  }
  const node = document.createElement('dialog');
  node.className = 'dialog lc-dialog';
  node.innerHTML = `<form class="lc-add-contact"><h2>${editing ? 'Edit contact' : 'New contact'}</h2>
    <label>Name<input name="name" maxlength="200" autocomplete="off" value="${esc(name)}" placeholder="Their name" /></label>
    <label>Mobile number<input name="phone" type="tel" inputmode="tel" autocomplete="off" value="${esc(phone)}" placeholder="01712-345678 or +880 1712-345678" /></label>
    <label>Email <small class="muted">(optional)</small><input name="email" type="text" inputmode="email" autocomplete="off" value="${esc(email)}" placeholder="name@example.com" /></label>
    <p class="lc-form-error" role="alert" hidden></p>
    <p class="lc-note">Saved to your own Lyrsoft Contacts. Only you can see them.</p>
    <div class="row end">${editing ? '<button type="button" class="btn danger" data-delete style="margin-right:auto">Delete</button>' : ''}<button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Save</button></div></form>`;
  document.body.append(node);
  const form = node.querySelector('form');
  const error = node.querySelector('.lc-form-error');
  const fail = (message) => {
    error.textContent = message;
    error.hidden = false;
  };
  node.addEventListener('close', () => node.remove());
  node.querySelector('[data-close]').addEventListener('click', () => node.close());
  node.querySelector('[data-delete]')?.addEventListener('click', async (event) => {
    if (!confirm(`Delete ${editing.name || 'this contact'} from your contacts?`)) return;
    event.target.disabled = true;
    try {
      await api('DELETE', `/contacts/${encodeURIComponent(editing.id)}`);
      node.close();
      toast(`Deleted ${editing.name || 'contact'}`);
      S.book = (S.book || []).filter((c) => c.id !== editing.id);
      S.matches.delete(editing.id);
      if (['contacts', 'new'].includes(S.route.view)) renderSide();
      else patchList();
    } catch (err) {
      fail(err.message);
      event.target.disabled = false;
    }
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    error.hidden = true;
    const data = new FormData(form);
    const n = String(data.get('name')).trim();
    const p = String(data.get('phone')).trim();
    const e = String(data.get('email')).trim();
    if (!n && !p && !e) return fail('Type a name and a mobile number.');
    if (p && digits(asciiDigits(p)).length < 3) return fail('Type the mobile number with digits, like 01712-345678.');
    const already = p && (S.book || []).find((c) => c.id !== editing?.id && c.phones.some((x) => sameNumber(x.value, p)));
    if (already) return fail(`${already.name} already has this number in your contacts.`);
    const button = form.querySelector('button.primary');
    button.disabled = true;
    try {
      // Editing replaces only the first number/email (the ones shown); the rest stay.
      const keep = (list, value, label) => (value ? [{ ...(list[0] || { label }), value }] : []).concat(list.slice(1));
      const { contact } = editing
        ? await api('PATCH', `/contacts/${encodeURIComponent(editing.id)}`, { name: n, phones: keep(editing.phones, p, 'mobile'), emails: keep(editing.emails, e, '') })
        : await api('POST', '/contacts', { contact: { name: n, phones: p ? [{ value: p, label: 'mobile' }] : [], emails: e ? [{ value: e, label: '' }] : [] } });
      node.close();
      toast(`Saved ${contact.name}`);
      S.book = [...(S.book || []).filter((c) => c.id !== contact.id), contact].sort((a, b) => a.name.localeCompare(b.name));
      if (S.route.view === 'contacts') renderSide();
      loadBook(true);
    } catch (err) {
      fail(err.message);
      button.disabled = false;
    }
  });
  node.showModal();
  setTimeout(() => form.querySelector(name ? 'input[name="phone"]' : 'input[name="name"]').focus());
}

// ---------------------------------------------------------------- Import contacts
// Right here in Lyr Chat, so it works in the phone app too: the app reads the phone's address book
// (LyrApp.readContacts, Android app 1.6.0+), Chrome on Android uses the Contact Picker, and everywhere
// else (iPhone, older apps) a .vcf file exported from the Contacts app. Same POST /contacts/import as Work.
const IMPORT_CHUNK = 400;
const nativeContacts = async () => {
  const info = await Native?.LyrApp?.info?.().catch(() => null);
  return Boolean(info?.contacts);
};
const hasContactPicker = () => 'contacts' in navigator && 'select' in navigator.contacts;
const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

async function importContactsDialog() {
  const fromApp = await nativeContacts();
  const picker = !fromApp && hasContactPicker();
  const ios = isIOS();
  const node = document.createElement('dialog');
  node.className = 'dialog lc-dialog';
  const fileHelp = ios
    ? `<ol class="lc-steps"><li>Open the <b>Contacts</b> app → <b>Lists</b> (top left).</li><li>Touch and hold <b>All Contacts</b> → <b>Export</b> → <b>Save to Files</b>.</li><li>Come back and tap <b>Choose .vcf file</b>.</li></ol>`
    : `<ol class="lc-steps"><li>Open your phone’s <b>Contacts</b> app → ⋮ or Settings → <b>Export</b> (or Import/export) → save a <b>.vcf</b> file.</li><li>Come back and tap <b>Choose .vcf file</b>.</li></ol>`;
  node.innerHTML = `<div class="lc-import"><h2>Import contacts</h2>
    <div data-step="pick">
      ${fromApp || picker ? `<button type="button" class="btn primary lc-wide" data-phone>📱 Import from this phone</button><p class="lc-note">${fromApp ? 'Lyr Chat asks once for permission to read your contacts.' : 'Pick the contacts you want, or select all.'}</p>` : ''}
      ${fromApp || picker ? '<p class="lc-note"><b>Or</b> use a contacts file:</p>' : fileHelp}
      <label class="btn lc-wide${fromApp || picker ? '' : ' primary'}">📂 Choose .vcf file<input type="file" multiple accept=".vcf,.vcard,.csv,.json,text/vcard,text/x-vcard,text/directory,text/csv,application/json" hidden /></label>
      <p class="lc-note">Works with phone exports, Google, iCloud and Outlook (vCard or CSV).</p>
    </div>
    <div data-step="preview" hidden></div>
    <p class="lc-form-error" role="alert" hidden></p>
    <div class="row end"><button type="button" class="btn" data-close>Close</button></div></div>`;
  document.body.append(node);
  const error = node.querySelector('.lc-form-error');
  const preview = node.querySelector('[data-step="preview"]');
  const fail = (message) => {
    error.textContent = message || '';
    error.hidden = !message;
  };
  let pending = null;
  const show = (contacts, source, label) => {
    fail('');
    contacts = contacts.filter((c) => c && (c.phones.length || c.emails.length || c.name));
    if (!contacts.length) return fail(`No contacts found in ${label}.`);
    pending = { contacts, source };
    const withPhone = contacts.filter((c) => c.phones.length).length;
    preview.innerHTML = `<p><b>${contacts.length.toLocaleString()}</b> contact${contacts.length === 1 ? '' : 's'} found in ${esc(label)} (${withPhone.toLocaleString()} with a phone number).</p>
      <p class="lc-note">People already in your contacts get the new details added; nothing is overwritten.</p>
      <p class="lc-note" data-progress hidden></p>
      <div class="row end"><button type="button" class="btn" data-back>Back</button><button type="button" class="btn primary" data-go>Import ${contacts.length.toLocaleString()}</button></div>`;
    node.querySelector('[data-step="pick"]').hidden = true;
    preview.hidden = false;
  };
  node.addEventListener('close', () => node.remove());
  node.querySelector('[data-close]').addEventListener('click', () => node.close());
  node.querySelector('input[type="file"]').addEventListener('change', async (event) => {
    const files = [...event.target.files];
    const found = [];
    try {
      for (const file of files) {
        if (file.size > 30 * 1024 * 1024) return fail(`${file.name} is too big (30 MB at most).`);
        found.push(...parseContactsFile(file.name, await file.text()).contacts);
      }
    } catch {
      return fail('Couldn’t read that file. Choose a .vcf (vCard) or CSV contacts file.');
    }
    if (files.length) show(found, null, files.length === 1 ? files[0].name : `${files.length} files`);
  });
  node.querySelector('[data-phone]')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    fail('');
    button.disabled = true;
    try {
      let entries;
      if (fromApp) {
        button.textContent = 'Reading your contacts…';
        ({ contacts: entries } = await Native.LyrApp.readContacts());
      } else {
        const props = await navigator.contacts.getProperties();
        entries = await navigator.contacts.select(['name', 'email', 'tel', ...(props.includes('address') ? ['address'] : [])], { multiple: true });
      }
      show((entries || []).map(fromDeviceContact), 'device', 'your phone');
    } catch (err) {
      const denied = /denied|permission/i.test(err?.message || '');
      if (denied) fail('Lyr Chat isn’t allowed to read your contacts. Allow it in your phone’s Settings → Apps → Lyr Chat → Permissions → Contacts, or use a .vcf file.');
      else if (err?.name !== 'AbortError' && err?.name !== 'InvalidStateError') fail(err?.message || String(err));
    }
    button.disabled = false;
    button.textContent = '📱 Import from this phone';
  });
  preview.addEventListener('click', async (event) => {
    if (event.target.closest('[data-back]')) {
      preview.hidden = true;
      node.querySelector('[data-step="pick"]').hidden = false;
      return;
    }
    const go = event.target.closest('[data-go]');
    if (!go || !pending) return;
    go.disabled = true;
    preview.querySelector('[data-back]').disabled = true;
    const progress = preview.querySelector('[data-progress]');
    progress.hidden = false;
    const totals = { created: 0, updated: 0, unchanged: 0, skipped: 0, full: false };
    try {
      const { contacts, source } = pending;
      for (let i = 0; i < contacts.length; i += IMPORT_CHUNK) {
        progress.textContent = `Importing ${i.toLocaleString()} of ${contacts.length.toLocaleString()}…`;
        const result = await api('POST', '/contacts/import', { contacts: contacts.slice(i, i + IMPORT_CHUNK), ...(source ? { source } : {}) });
        for (const k of ['created', 'updated', 'unchanged', 'skipped']) totals[k] += result[k] || 0;
        totals.full ||= result.full;
      }
      node.close();
      const parts = [totals.created && `${totals.created.toLocaleString()} added`, totals.updated && `${totals.updated.toLocaleString()} updated`, totals.unchanged && `${totals.unchanged.toLocaleString()} already there`].filter(Boolean);
      toast(`Contacts imported: ${parts.join(', ') || 'nothing new'}.${totals.full ? ' Your address book is full.' : ''}`);
    } catch (err) {
      fail(`${err.message} Contacts sent before this were saved; importing again won’t duplicate them.`);
      go.disabled = false;
      preview.querySelector('[data-back]').disabled = false;
    }
    await loadBook(true);
  });
  node.showModal();
}

function newGroupHtml() {
  const list = people();
  return `${sideHead('New group', '', '#/new')}
    <form class="lc-group" data-form="new-group">
      <input name="name" maxlength="80" required placeholder="Group name" aria-label="Group name" />
      <div class="lc-pick">${list.map((p) => `<label class="lc-row"><input type="checkbox" name="m" value="${esc(p.email)}" />${avatarHtml(p, 'avatar lc-av')}<span class="lc-row-main"><b>${esc(p.name || p.email)}</b><small>${esc(p.email)}</small></span></label>`).join('') || '<p class="lc-note">Groups can have people you work with or already chat with. Start a chat with someone first.</p>'}</div>
      <button class="btn primary big">Create group</button>
    </form>`;
}

function callsHtml() {
  const rows = S.calls;
  const role = S.me?.globalRole;
  return `${sideHead('Calls', rows?.length ? '<button class="btn small ghost" data-act="calls-clear" title="Clear your call history">Clear</button>' : '')}
    <div class="lc-list">${rows === null ? '<p class="loading">Loading…</p>' : rows.map((c) => {
      const arrow = c.direction === 'outgoing' ? '↗' : '↙';
      const what = c.missed ? 'Missed' : c.declined ? 'Declined' : c.direction === 'outgoing' ? 'Outgoing' : 'Incoming';
      return `<div class="lc-row lc-call${c.missed ? ' missed' : ''}">
        <a class="lc-call-open" href="#/chat/${encodeURIComponent(c.conv)}">${c.convType === 'group' ? '<span class="avatar lc-av group" aria-hidden="true">👥</span>' : avatarHtml({ name: c.title }, 'avatar lc-av')}
        <span class="lc-row-main"><b>${esc(c.title)}</b><small>${arrow} ${what} ${c.video ? 'video' : 'voice'} · ${esc(timeOf(c.startedAt))}${c.durationSec ? ` · ${durationText(c.durationSec)}` : ''}</small></span></a>
        <button class="lc-icon" data-act="call" data-conv="${esc(c.conv)}" data-video="0" aria-label="Voice call">${icon('phone')}</button>
        <button class="lc-icon" data-act="call" data-conv="${esc(c.conv)}" data-video="1" aria-label="Video call">${icon('video')}</button>
        <button class="lc-icon" data-act="call-delete" data-id="${esc(c.id)}" aria-label="Remove from call history" title="Remove from my history">${icon('trash')}</button>
        ${role === 'superadmin' ? `<button class="lc-icon" data-act="call-delete" data-id="${esc(c.id)}" data-everyone="1" aria-label="Delete for everyone" title="Delete for everyone">${icon('ban')}</button>` : ''}
      </div>`;
    }).join('') || '<div class="lc-empty"><p>No calls yet. Open a chat and tap the phone or camera button.</p></div>'}</div>`;
}

function settingsHtml() {
  const me = S.me;
  const profile = me.profile || {};
  const pushRow = {
    'native-later': '<p>📞 Calls and messages ring while Lyr Chat is open. Notifications when it’s closed are coming in an app update.</p>',
    granted: '<p>🔔 Notifications are on for this device.</p><button class="btn small" data-act="push-off">Turn off</button>',
    off: '<p>🔕 Notifications are off for this device.</p><button class="btn small primary" data-act="push-on">Turn on</button>',
    default: '<p>Get messages and calls when the app is closed.</p><button class="btn small primary" data-act="push-on">Turn on notifications</button>',
    denied: '<p>🔕 Notifications are blocked. Allow them for lyrsoft.com in your browser’s site settings.</p>',
    unsupported: isIos() && !standalone()
      ? '<p>📲 On iPhone and iPad, tap <b>Share → Add to Home Screen</b>, then open Lyr Chat from your home screen to turn on notifications.</p>'
      : '<p>This browser can’t show notifications.</p>',
  }[S.push] || '<p class="muted">Checking notifications…</p>';
  return `${sideHead('Settings')}
    <div class="lc-settings">
      <section class="lc-card lc-me">${avatarHtml({ name: me.name, email: me.email, avatar: profile.avatar }, 'avatar lc-av big')}<div><b>${esc(me.name || me.email)}</b><small>${esc(me.email)}</small><small>${profile.phoneVerified ? `📱 ${esc(profile.phone)} · people can find you by this number` : '📱 <a href="/app/#/profile" target="_blank" rel="noopener">Verify your mobile number</a> so people can find you by it'}</small></div></section>
      <section class="lc-card"><h2>Notifications</h2>${pushRow}</section>
      ${affiliateHtml()}
      <section class="lc-card lc-sounds"><h2>Sounds</h2>
        ${[['ring', 'Ringtone', RINGTONES], ['tone', 'Message tone', MESSAGE_TONES]].map(([kind, label, list]) => `<label class="lc-sound"><span>${label}</span>
          <select data-sound="${kind}">${list.map(([id, name]) => `<option value="${id}"${sounds.get(kind) === id ? ' selected' : ''}>${esc(name)}</option>`).join('')}</select>
          <button type="button" class="btn small" data-act="sound-play" data-kind="${kind}" aria-label="Play ${label.toLowerCase()}">${icon('play')}</button></label>
          <label class="lc-volume"><span>${icon(sounds.volume(kind) ? 'speaker' : 'speakerLow')}</span><input type="range" min="0" max="100" step="5" value="${Math.round(sounds.volume(kind) * 100)}" data-volume="${kind}" aria-label="${label} volume" /><b>${Math.round(sounds.volume(kind) * 100)}%</b></label>`).join('')}
        <p class="muted">${Native ? 'Used for calls and messages, also when Lyr Chat is closed. Your phone’s ring and notification volume apply too; during a call the volume buttons change the call’s volume.' : 'Used while Lyr Chat is open. When it’s closed, your browser plays its own notification sound. During a call, use Call volume under ⋯ More.'}</p>
      </section>
      ${inApp() ? '' : `<section class="lc-card"><h2>Android app</h2><p>${isAndroid() ? 'Get Lyr Chat as an app on this phone.' : 'Get Lyr Chat on your Android phone, with notifications and your ringtone when it’s closed.'}</p><a class="btn small primary" href="${APK_URL}" download="LyrChat.apk">⬇ Download for Android</a><p class="muted">${isAndroid() ? 'Open the downloaded file. If Android asks, allow your browser to install apps, then tap Install.' : 'On your phone, open <b>lyrsoft.com/download/lyrchat.apk</b>.'}</p></section>`}
      ${S.installEvent ? '<section class="lc-card"><h2>Install</h2><p>Add Lyr Chat to your home screen or desktop.</p><button class="btn small primary" data-act="install">⬇ Install Lyr Chat</button></section>' : ''}
      <section class="lc-card"><h2>Blocked people</h2>${S.blocked === null ? '<p class="muted">Loading…</p>' : S.blocked.length ? `<ul class="lc-blocked">${S.blocked.map((b) => `<li><span>${esc(b.name)}</span><button class="btn small" data-act="unblock" data-conv="${esc(b.conv)}">Unblock</button></li>`).join('')}</ul>` : '<p class="muted">No one. Block someone from the ⋮ menu in a chat.</p>'}</section>
      <section class="lc-card"><h2>Chats</h2>
        <p><a href="#/starred">★ Starred messages</a> · <a href="#/archived">🗄 Archived chats</a></p>
      </section>
      <section class="lc-card"><h2>More</h2>
        <p><a href="/app/#/drive" target="_blank" rel="noopener">💾 Lyr Drive</a> · <a href="/app/#/notes" target="_blank" rel="noopener">📝 Lyr Notes</a> · <a href="/app/#/connections" target="_blank" rel="noopener">🔗 Slack, Teams &amp; more</a></p>
        <p><a href="/app/#/contacts" target="_blank" rel="noopener">📇 Contacts</a> · <a href="/app/#/meetings" target="_blank" rel="noopener">📅 Scheduled meetings</a> · <a href="/app/" target="_blank" rel="noopener">Lyrsoft Work</a></p>
        <button class="btn small ghost danger" data-act="sign-out">Sign out</button>
      </section>
      ${accountsCardHtml()}
      <section class="lc-card"><h2>Delete account</h2>
        <p class="muted">Deletes your Lyr account for good: you can’t sign in to Lyr Chat, Lyrsoft, Lyrcloud, Lyrtrip, Lyrpay or Lyrshop with it any more. Your contacts, chat list, call history and verified number are erased and you leave your groups. Messages you sent stay in other people’s chats.</p>
        <button class="btn small danger" data-act="delete-account">Delete my account…</button>
      </section>
    </div>`;
}

function accountsCardHtml() {
  const list = savedAccounts();
  const me = S.me.email;
  const rows = [{ email: me, name: S.me.profile?.name || S.me.name || '' }, ...list.filter((a) => a.email !== me)];
  return `<section class="lc-card"><h2>Accounts</h2>
    <ul class="lc-accounts">${rows.map((a) => `<li>${avatarHtml({ name: a.name || a.email, email: a.email }, 'avatar lc-av')}<span class="lc-row-main"><b>${esc(a.name || a.email)}</b><small>${esc(a.email)}</small></span>
      ${a.email === me ? '<span class="lc-admin-tag">In use</span>' : `<button class="btn small primary" data-act="switch-account" data-email="${esc(a.email)}">Switch</button><button class="lc-icon" data-act="forget-account" data-email="${esc(a.email)}" title="Remove from this device" aria-label="Remove ${esc(a.email)} from this device">${icon('close')}</button>`}</li>`).join('')}</ul>
    ${rows.length < ACCOUNTS_MAX ? '<button class="btn small" data-act="add-account">＋ Add account</button>' : ''}
    <p class="muted small">Switch between accounts without signing out. Notifications come for the account in use.</p>
  </section>`;
}

// Two steps: Lyrsoft erases its data (work API), then Lyrcloud deletes the sign-in (account API).
function deleteAccountDialog() {
  const node = document.createElement('dialog');
  node.className = 'dialog lc-dialog';
  node.innerHTML = `<form class="lc-add-contact"><h2>Delete your account?</h2>
    <p>This permanently deletes <b>${esc(S.me.email)}</b> from every Lyr app. It can’t be undone.</p>
    <p class="muted">If you have money in Lyrpay or paid plans, withdraw or cancel them first. If you own a Lyrsoft Work workspace with other people, make someone else the owner first.</p>
    <label><span>Type <b>DELETE</b> to confirm</span><input name="confirm" autocomplete="off" autocapitalize="characters" /></label>
    <p class="lc-form-error" role="alert" hidden></p>
    <div class="row end"><button type="button" class="btn" data-close>Cancel</button><button class="btn danger" disabled>Delete account</button></div></form>`;
  document.body.append(node);
  const form = node.querySelector('form');
  const input = form.querySelector('input');
  const go = form.querySelector('button.danger');
  const error = node.querySelector('.lc-form-error');
  input.addEventListener('input', () => (go.disabled = input.value.trim() !== 'DELETE'));
  node.addEventListener('close', () => node.remove());
  node.querySelector('[data-close]').addEventListener('click', () => node.close());
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (input.value.trim() !== 'DELETE') return;
    go.disabled = true;
    go.textContent = 'Deleting…';
    error.hidden = true;
    try {
      await disablePush(true).catch(() => {});
      await api('POST', '/me/delete', { confirm: 'DELETE' });
      const response = await authFetch('/me', { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirm: 'DELETE' }) });
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'Couldn’t delete your sign-in. Try again.');
      const email = S.me.email;
      forgetAccount(email);
      clearTokens();
      try {
        localStorage.removeItem(KEEP_KEY);
      } catch {}
      alert('Your account has been deleted.');
      // Another account on this device carries on; otherwise back to sign-in.
      const next = savedAccounts()[0];
      if (next) {
        sessionStorage.setItem(TOKENS_KEY, next.tokens);
        try {
          localStorage.setItem(KEEP_KEY, next.tokens);
        } catch {}
      }
      location.replace('/chat/');
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
      go.disabled = false;
      go.textContent = 'Delete account';
    }
  });
  node.showModal();
  setTimeout(() => input.focus());
}

// ---------------------------------------------------------------- the open conversation

function convInfo(id) {
  const listed = findConversation(id);
  const conversation = views.get(id)?.conversation;
  const type = conversation?.type || listed?.type || 'dm';
  return {
    type,
    title: listed?.title || conversation?.title || 'Chat',
    request: conversation?.request || listed?.request || 'none',
    blocked: conversation?.blocked ?? listed?.blocked ?? false,
    support: Boolean(conversation?.support),
    official: conversation?.official || listed?.official || null,
    with: listed?.with ?? null,
    label: conversation?.label || '',
    canCall: conversation ? conversation.canCall : ['dm', 'group'].includes(type) && (listed?.request || 'none') === 'none',
    members: conversation?.members?.length || listed?.memberCount || 0,
    canDelete: Boolean(conversation?.canDelete ?? listed?.canDelete),
    isAdmin: Boolean(conversation?.isAdmin ?? listed?.isAdmin),
    muted: conversation?.prefs?.muted ?? listed?.muted ?? null,
    archived: Boolean(conversation?.prefs?.archived ?? listed?.archived),
    pinned: Boolean(conversation?.prefs?.pinned ?? listed?.pinned),
  };
}

function convHeadHtml(id) {
  const c = convInfo(id);
  const view = views.get(id);
  const sub = c.type === 'group' ? `${c.members} members${c.isAdmin ? ' · you’re an admin' : ''}` : c.type === 'ws' ? 'Team channel' : view?.activeText() || '';
  const visitorSide = c.official && c.request !== 'incoming' && !c.with;
  const avatar = c.type === 'group' ? '<span class="avatar lc-av group" aria-hidden="true">👥</span>' : c.type === 'ws' ? '<span class="avatar lc-av group" aria-hidden="true">🏢</span>' : visitorSide ? officialAvatar(c.title, c.official) : `<span class="lc-av-wrap">${avatarHtml({ name: c.title }, 'avatar lc-av')}${c.official ? officialCorner(c.official) : ''}</span>`;
  const callButtons = ['dm', 'group'].includes(c.type)
    ? `<button class="lc-icon" data-act="call" data-conv="${esc(id)}" data-video="0"${c.canCall ? '' : ' disabled'} title="${c.canCall ? 'Voice call' : 'Calls work once they accept your request'}" aria-label="Voice call">${icon('phone')}</button><button class="lc-icon" data-act="call" data-conv="${esc(id)}" data-video="1"${c.canCall ? '' : ' disabled'} title="${c.canCall ? 'Video call' : 'Calls work once they accept your request'}" aria-label="Video call">${icon('video')}</button>`
    : '';
  const menu = S.menu
    ? `<div class="lc-menu" role="menu">
        ${c.type === 'dm' ? `${c.blocked ? `<button data-act="unblock" data-conv="${esc(id)}">✅ Unblock</button>` : `<button data-act="block" data-conv="${esc(id)}">🚫 Block</button>`}<button data-act="report" data-conv="${esc(id)}">⚠️ Report and block</button>` : ''}
        ${c.type === 'group' ? `<button data-act="group-info" data-conv="${esc(id)}">ℹ️ Group info &amp; members</button><button data-act="group-add" data-conv="${esc(id)}">➕ Add people</button>${c.isAdmin ? `<button data-act="group-members" data-conv="${esc(id)}">👥 Remove members</button>` : ''}` : ''}
        <button data-act="conv-mute" data-conv="${esc(id)}">${c.muted ? '🔔 Unmute' : '🔕 Mute notifications'}</button>
        <button data-act="conv-pref" data-pref="pinned" data-conv="${esc(id)}">${c.pinned ? '📌 Unpin chat' : '📌 Pin chat'}</button>
        <button data-act="conv-pref" data-pref="archived" data-conv="${esc(id)}">${c.archived ? '🗄 Unarchive' : '🗄 Archive chat'}</button>
        <a href="#/starred">★ Starred messages</a>
        ${c.type === 'group' ? `<button data-act="group-leave" data-conv="${esc(id)}">🚪 Leave group</button>` : ''}
        <button class="danger" data-act="conv-clear" data-conv="${esc(id)}">🗑 Delete chat for me</button>
        ${c.canDelete ? `<button class="danger" data-act="conv-delete" data-conv="${esc(id)}">🗑 ${c.type === 'ws' ? 'Clear history' : c.type === 'group' ? 'Delete group for everyone' : 'Delete for everyone'}</button>` : ''}
        <a href="/app/#/chat/${encodeURIComponent(id)}" target="_blank" rel="noopener">Open in Lyrsoft Work</a>
      </div>`
    : '';
  const title = c.type === 'group' ? `<button class="lc-conv-title lc-title-btn" data-act="group-info" data-conv="${esc(id)}" title="Group info"><b>${esc(c.title)}</b><small>${esc(sub)}</small></button>` : `<div class="lc-conv-title"><b>${esc(c.title)}${visitorSide ? VERIFIED : ''}</b><small>${esc(visitorSide ? 'Official account' : sub)}</small></div>`;
  return `<a class="lc-icon lc-back" href="#/" aria-label="Back">${icon('back')}</a>${avatar}${title}
    <div class="lc-head-actions">${callButtons}<button class="lc-icon" data-act="menu" aria-label="More">${icon('more')}</button>${menu}</div>`;
}

function requestBarHtml(id) {
  const c = convInfo(id);
  if (c.blocked) return `<div class="lc-request">You blocked ${esc(c.title)}. They can’t message or call you here. <button class="btn small" data-act="unblock" data-conv="${esc(id)}">Unblock</button></div>`;
  if (c.request === 'incoming' && c.support) {
    const as = c.official ? `the official ${c.label} account` : 'Lyrsoft Support';
    return `<div class="lc-request"><p><b>${esc(c.title.split(' · ')[0])}</b> wrote to ${esc(as)}${c.official ? '' : ` from ${esc(c.label || 'a Lyr site')}`}. Reply to help them. They see you as ${esc(c.official ? c.label : 'Lyrsoft Support')}, never your email.</p>
      <div class="lc-request-buttons"><button class="btn primary small" data-act="accept" data-conv="${esc(id)}">Accept</button><button class="btn small" data-act="delete-request" data-conv="${esc(id)}">Delete</button><button class="btn small" data-act="block" data-conv="${esc(id)}">Block</button></div></div>`;
  }
  if (c.request === 'outgoing' && c.support) {
    const who = c.official ? `the official ${c.title} account` : 'Lyrsoft Support';
    const getApp = !inApp() ? ` <a class="btn small primary" href="${APK_URL}" download="LyrChat.apk">📱 Get the Lyr Chat app</a>` : '';
    return `<div class="lc-request muted">💬 You’re chatting with ${esc(who)}. We usually reply within a few hours; you’ll get a notification.${getApp}</div>`;
  }
  if (c.request === 'incoming') {
    return `<div class="lc-request"><p><b>${esc(c.title)}</b> isn’t in your workspaces and wants to chat. Accepting (or replying) lets them see your email and call you.</p>
      <div class="lc-request-buttons"><button class="btn primary small" data-act="accept" data-conv="${esc(id)}">Accept</button><button class="btn small" data-act="delete-request" data-conv="${esc(id)}">Delete</button><button class="btn small" data-act="block" data-conv="${esc(id)}">Block</button><button class="btn small ghost danger" data-act="report" data-conv="${esc(id)}">Report</button></div></div>`;
  }
  if (c.request === 'outgoing') return `<div class="lc-request muted">⏳ Message request sent. ${esc(c.title.split(' · ')[0] || 'They')} can read your messages and accept. You can call once they do.</div>`;
  return '';
}

function patchConvHead() {
  const main = app.querySelector('.lc-main');
  const id = main?.dataset.conv;
  if (!id) return;
  const head = main.querySelector('.lc-conv-head');
  if (head) head.innerHTML = convHeadHtml(id);
  const bar = main.querySelector('.lc-request-host');
  if (bar) bar.innerHTML = requestBarHtml(id);
}

function renderMain() {
  const main = app.querySelector('.lc-main');
  if (!main) return;
  const { view, conv } = S.route;
  if (view !== 'lyrbot') delete main.dataset.bot;
  if (view === 'chat') {
    if (main.dataset.conv !== conv) {
      main.dataset.conv = conv;
      S.menu = false;
      main.innerHTML = `<header class="lc-conv-head"></header><div class="lc-request-host"></div><div class="lc-conv-host"></div>`;
      const v = viewFor(conv);
      v.mount(main.querySelector('.lc-conv-host')).then(() => {
        patchConvHead();
        jumpToMessage(v);
        if (isWide()) v.focus();
      }).catch((error) => {
        main.querySelector('.lc-conv-host').innerHTML = `<div class="lc-empty"><p>${esc(error.message)}</p><a class="btn" href="#/">Back to chats</a></div>`;
      });
    }
    patchConvHead();
    jumpToMessage(views.get(conv));
    return;
  }
  // Leaving a conversation stops its polling, unless the call's chat panel is showing it.
  const old = main.dataset.conv && views.get(main.dataset.conv);
  if (old && !old.el?.closest('#call-root')) old.unmount();
  delete main.dataset.conv;
  if (view === 'lyrbot') {
    if (!main.dataset.bot) {
      main.dataset.bot = '1';
      const bot = mountLyrbot(main, { backIcon: icon('back'), onChange: patchList });
      if (isWide()) bot.focus();
    }
    return;
  }
  if (view === 'join') {
    const j = S.join;
    main.innerHTML = !j ? '<p class="loading">Loading invite…</p>' : j.error
      ? `<div class="lc-empty lc-join"><span class="lc-join-icon" aria-hidden="true">🔗</span><h2>Invite link</h2><p class="muted">${esc(j.error)}</p><a class="btn" href="#/">Back to chats</a></div>`
      : `<div class="lc-empty lc-join"><span class="avatar lc-av huge group" aria-hidden="true">👥</span><h2>${esc(j.title)}</h2><p class="muted">Group · ${j.memberCount} member${j.memberCount === 1 ? '' : 's'}</p>${j.description ? `<p class="lc-join-desc">${esc(j.description)}</p>` : ''}
        <div class="lc-invite-buttons">${j.member ? `<a class="btn primary big" href="#/chat/${encodeURIComponent(j.id)}">Open group</a>` : `<button class="btn primary big" data-act="join-group" data-code="${esc(S.route.code)}">Join group</button>`}<a class="btn ghost" href="#/">Not now</a></div></div>`;
    return;
  }
  if (view === 'meet') {
    main.innerHTML = `<div class="lc-empty lc-join"><span class="lc-join-icon" aria-hidden="true">${icon('video')}</span><h2>Join the call</h2><p class="muted">Your browser will ask for your microphone and camera.</p>
      <div class="lc-invite-buttons"><button class="btn primary big" data-act="join" data-meeting="${esc(S.route.meetingId)}" data-video="0">📞 Join with audio</button><button class="btn big" data-act="join" data-meeting="${esc(S.route.meetingId)}" data-video="1">📹 Join with video</button></div>
      <a class="btn ghost" href="#/">Back to chats</a></div>`;
    return;
  }
  main.innerHTML = `<div class="lc-empty lc-welcome"><img src="/brand/lyrsoft-mark.svg" alt="" width="64" height="64" /><h2>Lyr Chat</h2><p class="muted">Messages, voice and video calls with anyone on Lyrsoft.</p><a class="btn primary" href="#/new">Start a chat</a></div>`;
}

// From Starred messages (#/chat/<conv>?m=<id>): scroll to the message and flash it.
function jumpToMessage(v) {
  const id = S.route.params.get('m');
  if (!id || !v?.el) return;
  const node = v.el.querySelector(`#cv-${CSS.escape(id)}`);
  if (!node) return;
  node.scrollIntoView({ block: 'center' });
  node.classList.add('flash');
  setTimeout(() => node.classList.remove('flash'), 1400);
}

// ---------------------------------------------------------------- group info: members, admins, settings, invite link

// { members: true } scrolls to the member list (the "Remove members" shortcut).
async function groupInfoDialog(conv, { members: toMembers = false } = {}) {
  S.menu = false;
  patchConvHead();
  let v = viewFor(conv);
  if (!v.conversation) await v.load();
  const draw = () => {
    const c = v.conversation;
    const me = S.me.email;
    const admins = new Set(c.admins || []);
    const members = [...(c.members || [])].sort((a, b) => Number(admins.has(b)) - Number(admins.has(a)) || (c.names?.[a] || a).localeCompare(c.names?.[b] || b));
    const st = c.settings || {};
    return `<div class="lc-ginfo">
      <header class="lc-ginfo-head"><span class="avatar lc-av huge group" aria-hidden="true">👥</span>
        <h2>${esc(c.title)}</h2><p class="muted">Group · ${members.length} member${members.length === 1 ? '' : 's'}</p>
        ${c.canEditInfo ? `<button type="button" class="btn small" data-g="rename">✎ Edit name</button>` : ''}</header>
      <section><h3>Description</h3>${c.description ? `<p class="lc-ginfo-desc">${esc(c.description)}</p>` : '<p class="muted">No description.</p>'}${c.canEditInfo ? `<button type="button" class="btn small ghost" data-g="describe">${c.description ? 'Edit description' : 'Add description'}</button>` : ''}</section>
      ${c.isAdmin ? `<section><h3>Invite link</h3>${c.inviteCode
        ? `<p class="lc-ginfo-link"><code>${esc(`${location.origin}/chat/#/join/${c.inviteCode}`)}</code></p><div class="lc-invite-buttons"><button type="button" class="btn small primary" data-g="link-copy">⧉ Copy</button><button type="button" class="btn small" data-g="link-share">↗ Share</button><button type="button" class="btn small" data-g="link-reset">↻ Reset link</button><button type="button" class="btn small ghost danger" data-g="link-off">Turn off</button></div><p class="muted small">Anyone with the link can join after signing in to Lyrsoft.</p>`
        : '<button type="button" class="btn small primary" data-g="link-make">🔗 Create invite link</button><p class="muted small">Let people join by link, like a WhatsApp group link.</p>'}</section>
      <section><h3>Group settings</h3>
        <label class="lc-switch"><input type="checkbox" data-g-set="adminsOnly"${st.adminsOnly ? ' checked' : ''} /><span><b>Only admins can send messages</b><small>Turn this group into announcements</small></span></label>
        <label class="lc-switch"><input type="checkbox" data-g-set="lockInfo"${st.lockInfo ? ' checked' : ''} /><span><b>Only admins can edit group info</b><small>Name, description and pinned messages</small></span></label>
        <label class="lc-switch"><input type="checkbox" data-g-set="membersAdd"${st.membersAdd !== false ? ' checked' : ''} /><span><b>Members can add people</b><small>Otherwise only admins add members</small></span></label>
      </section>` : ''}
      <section><h3>${members.length} members</h3>
        ${c.canAdd ? '<button type="button" class="lc-row lc-ginfo-add" data-g="add"><span class="avatar lc-av group" aria-hidden="true">➕</span><span class="lc-row-main"><b>Add members</b></span></button>' : ''}
        ${c.isAdmin ? '<button type="button" class="lc-row lc-ginfo-add" data-g="link-make"><span class="avatar lc-av group" aria-hidden="true">🔗</span><span class="lc-row-main"><b>Invite via link</b></span></button>' : ''}
        ${c.isAdmin && members.length > 1 ? '<p class="muted small">Tap Remove next to someone, or long-press them on a phone.</p>' : ''}
        <ul class="lc-ginfo-members">${members.map((e) => {
          const name = e === me ? 'You' : c.names?.[e] || e;
          return `<li>${avatarHtml({ name: c.names?.[e] || e, email: e }, 'avatar lc-av')}<span class="lc-row-main"><b>${esc(name)}</b><small>${esc(e === me ? '' : e)}</small></span>${admins.has(e) ? '<span class="lc-admin-tag">Admin</span>' : ''}
            ${c.isAdmin && e !== me ? `<span class="lc-ginfo-actions">${admins.has(e) ? `<button type="button" class="btn small ghost" data-g="admin-off" data-email="${esc(e)}">Dismiss as admin</button>` : `<button type="button" class="btn small ghost" data-g="admin-on" data-email="${esc(e)}">Make admin</button>`}<button type="button" class="btn small ghost danger" data-g="remove" data-email="${esc(e)}">Remove</button></span>` : ''}</li>`;
        }).join('')}</ul>
      </section>
      <section class="lc-ginfo-danger">
        <button type="button" class="btn small ghost danger" data-g="leave">🚪 Exit group</button>
        ${c.canDelete ? '<button type="button" class="btn small ghost danger" data-g="delete">🗑 Delete group for everyone</button>' : ''}
      </section>
    </div>`;
  };
  const node = document.createElement('dialog');
  node.className = 'dialog lc-dialog lc-ginfo-dialog';
  node.innerHTML = `<div class="lc-ginfo-wrap">${draw()}</div><div class="row end"><button type="button" class="btn" data-g="close">Close</button></div>`;
  document.body.append(node);
  if (toMembers) setTimeout(() => node.querySelector('.lc-ginfo-members')?.closest('section')?.scrollIntoView({ block: 'start' }));
  const redraw = async () => {
    await v.load().catch(() => {});
    if (v.el) v.render();
    node.querySelector('.lc-ginfo-wrap').innerHTML = draw();
    refreshList();
    patchConvHead();
  };
  const path = `/chat/${encodeURIComponent(conv)}`;
  const linkUrl = () => `${location.origin}/chat/#/join/${v.conversation.inviteCode}`;
  node.addEventListener('close', () => node.remove());
  node.addEventListener('change', async (e) => {
    const box = e.target.closest('[data-g-set]');
    if (!box) return;
    try {
      await api('PATCH', path, { settings: { [box.dataset.gSet]: box.checked } });
      await redraw();
    } catch (error) {
      toast(error.message);
      box.checked = !box.checked;
    }
  });
  node.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-g]');
    if (!b) return;
    const g = b.dataset.g;
    const who = b.dataset.email;
    const name = who && (v.conversation.names?.[who] || who);
    try {
      if (g === 'close') return node.close();
      if (g === 'rename') {
        const title = prompt('Group name', v.conversation.title);
        if (!title?.trim()) return;
        await api('PATCH', path, { name: title });
      } else if (g === 'describe') {
        const description = prompt('Group description', v.conversation.description || '');
        if (description === null) return;
        await api('PATCH', path, { description });
      } else if (g === 'add') {
        node.close();
        return actions['group-add']({ dataset: { conv } });
      } else if (g === 'admin-on' || g === 'admin-off') {
        await api('POST', `${path}/admins`, { email: who, on: g === 'admin-on' });
        toast(g === 'admin-on' ? `${name} is now an admin` : `${name} is no longer an admin`);
      } else if (g === 'remove') {
        if (!confirm(`Remove ${name} from “${v.conversation.title}”?`)) return;
        await api('DELETE', `${path}/members/${encodeURIComponent(who)}`);
        toast(`Removed ${name}`);
      } else if (g === 'link-make' || g === 'link-reset') {
        if (g === 'link-reset' && !confirm('Reset the invite link? The old link stops working.')) return;
        await api('POST', `${path}/invite`, { reset: g === 'link-reset' });
      } else if (g === 'link-off') {
        await api('DELETE', `${path}/invite`);
      } else if (g === 'link-copy') {
        await navigator.clipboard.writeText(linkUrl());
        return toast('Invite link copied');
      } else if (g === 'link-share') {
        const text = `Join my Lyr Chat group “${v.conversation.title}”: ${linkUrl()}`;
        if (navigator.share) await navigator.share({ title: v.conversation.title, text, url: linkUrl() }).catch(() => {});
        else {
          await navigator.clipboard.writeText(text);
          toast('Invite copied');
        }
        return;
      } else if (g === 'leave') {
        node.close();
        return actions['group-leave']({ dataset: { conv } });
      } else if (g === 'delete') {
        node.close();
        return actions['conv-delete']({ dataset: { conv } });
      }
      await redraw();
    } catch (error) {
      toast(error.message);
    }
  });
  node.showModal();
}

async function setPrefs(conv, prefs) {
  try {
    await api('PATCH', `/chat/${encodeURIComponent(conv)}/prefs`, prefs);
    S.menu = false;
    await reloadConversation(conv);
  } catch (error) {
    toast(error.message);
  }
}

// ---------------------------------------------------------------- call overlays

function renderBanner() {
  const node = app.querySelector('.lc-banner');
  if (!node) return;
  const html = meetings.banner();
  node.hidden = !html;
  node.innerHTML = html;
  renderCalling();
}

function renderCalling() {
  const node = app.querySelector('.lc-calling');
  if (!node) return;
  const out = S.outgoing && meetings.banner() ? S.outgoing : null;
  node.hidden = !out;
  node.innerHTML = out ? `<span class="lc-pulse" aria-hidden="true">${icon(out.call.video ? 'video' : 'phone')}</span><span>Calling <b>${esc(out.title)}</b>… <small>Ringing</small></span><button class="btn small danger" data-act="cancel-call">End</button>` : '';
}

function renderRing() {
  const node = app.querySelector('.lc-ring');
  if (!node) return;
  const call = S.incoming;
  node.hidden = !call;
  if (!call) return (node.innerHTML = '');
  const group = call.convType === 'group';
  node.innerHTML = `
    <div class="lc-ring-card" role="dialog" aria-label="Incoming call">
      ${avatarHtml({ name: call.from }, 'avatar lc-av huge')}
      <p class="lc-ring-what">Incoming ${call.video ? 'video' : 'voice'} call${group ? ` · ${esc(call.title)}` : ''}</p>
      <h2>${esc(call.from)}</h2>
      <div class="lc-ring-buttons">
        <button class="lc-ring-btn decline" data-act="decline-call" aria-label="Decline"><span>${icon('hangup')}</span>Decline</button>
        ${call.video ? `<button class="lc-ring-btn answer" data-act="answer-call" data-video="0" aria-label="Answer with audio"><span>${icon('phone')}</span>Audio</button>` : ''}
        <button class="lc-ring-btn answer" data-act="answer-call" data-video="${call.video ? '1' : '0'}" aria-label="Answer"><span class="lc-ring-go">${icon(call.video ? 'video' : 'phone')}</span>${call.video ? 'Video' : 'Answer'}</button>
      </div>
    </div>`;
}

// ------------------------------------------------------------------ routing and events

async function route() {
  S.route = parseRoute();
  const { view } = S.route;
  if (view === 'calls' && S.calls === null) loadCalls();
  if (view === 'calls' && S.calls) loadCalls();
  if (view === 'settings') loadBlocked();
  if (view === 'starred') loadStarred();
  if (view === 'join') {
    S.join = null;
    api('GET', `/chat/join/${encodeURIComponent(S.route.code)}`)
      .then((j) => (S.join = j))
      .catch((error) => (S.join = { error: error.message }))
      .finally(() => S.route.view === 'join' && renderMain());
  }
  if (view === 'contacts' || view === 'new') loadBook();
  if (view === 'new' && S.route.params.get('to') === 'support') {
    // From Lyrbot's "Lyr Chat" button on a Lyr site: straight into a chat with Lyrsoft Support.
    try {
      const dm = await api('POST', '/chat/dm', { support: S.route.params.get('site') || 'Lyrsoft', app: Boolean(Native) });
      await refreshList();
      return go(`#/chat/${encodeURIComponent(dm.id)}`);
    } catch (error) {
      toast(error.message);
    }
  } else if (view === 'new' && S.route.params.get('to')) {
    S.newQuery = S.route.params.get('to');
    openDm(S.newQuery);
  }
  if (view === 'incoming') {
    try {
      const { call } = await api('GET', `/calls/${encodeURIComponent(S.route.callId)}`);
      if (call.ringing && S.route.params.get('answer') === '1') {
        S.incoming = call;
        await answer(call, call.video);
      } else if (call.ringing) {
        S.incoming = call;
        ringer.ring();
      } else toast(call.status === 'answered' ? 'This call was answered on another device.' : 'This call has ended.');
    } catch (error) {
      toast(error.message);
    }
    history.replaceState(null, '', S.incoming?.conv ? `#/chat/${encodeURIComponent(S.incoming.conv)}` : '#/');
    S.route = parseRoute();
  }
  if (view === 'chat' && !findConversation(S.route.conv)) refreshList();
  render();
}

const actions = {
  'push-on': () => enablePush(true).then(render),
  'push-off': () => disablePush().then(render),
  'sound-play': (button) => ringer.preview(button.dataset.kind, button.closest('.lc-sound').querySelector('select').value),
  install: async () => {
    const event = S.installEvent;
    S.installEvent = null;
    await event?.prompt();
    render();
  },
  'sign-out': async () => {
    if (!confirm('Sign out of Lyr Chat on this device?')) return;
    await disablePush(true).catch(() => {});
    forgetAccount(S.me.email);
    try {
      localStorage.removeItem(KEEP_KEY);
    } catch {}
    // Another account on this device: carry on with it instead of the sign-in page.
    const next = savedAccounts()[0];
    if (next) {
      clearTokens();
      sessionStorage.setItem(TOKENS_KEY, next.tokens);
      localStorage.setItem(KEEP_KEY, next.tokens);
      return location.replace('/chat/');
    }
    // In the phone app, signing out just forgets this device's session.
    if (Native) {
      clearTokens();
      return location.replace('/chat/');
    }
    logout();
  },
  'add-account': () => addAccount(),
  'switch-account': (t) => switchAccount(t.dataset.email),
  'forget-account': (t) => {
    if (!confirm(`Remove ${t.dataset.email} from this device? You can add it again by signing in.`)) return;
    forgetAccount(t.dataset.email);
    renderSide();
  },
  'delete-account': () => deleteAccountDialog(),
  dm: (t) => openDm(t.dataset.to),
  'chat-contact': async (t) => {
    try {
      const dm = await dmContact(t.dataset.id);
      go(`#/chat/${encodeURIComponent(dm.id)}`);
    } catch (error) {
      toast(error.message);
    }
  },
  'call-contact': async (t) => {
    try {
      const dm = await dmContact(t.dataset.id);
      if (dm.request === 'outgoing') {
        toast('They need to accept your message first. Say hello!');
        return go(`#/chat/${encodeURIComponent(dm.id)}`);
      }
      await startCall(dm.id, t.dataset.video === '1');
    } catch (error) {
      toast(error.message);
    }
  },
  'import-contacts': () => importContactsDialog(),
  'add-contact': (t) => addContactDialog({ phone: t.dataset.phone || '', email: t.dataset.email || '' }),
  'edit-contact': (t) => {
    const contact = S.book?.find((x) => x.id === t.dataset.id);
    if (contact) addContactDialog({ contact });
  },
  'invite-contact': (t) => {
    const c = S.book?.find((x) => x.id === t.dataset.id);
    if (c) inviteDialog(c);
  },
  'aff-copy': async () => {
    try {
      await navigator.clipboard.writeText(INVITE_URL);
      toast('Invite link copied');
    } catch {
      window.prompt('Copy your invite link:', INVITE_URL);
    }
  },
  'share-invite': async () => {
    try {
      if (navigator.share) await navigator.share({ title: 'Lyr Chat', text: INVITE_TEXT, url: INVITE_URL });
      else {
        await navigator.clipboard.writeText(INVITE_TEXT);
        toast('Invite copied');
      }
    } catch {}
  },
  call: (t) => startCall(t.dataset.conv, t.dataset.video === '1'),
  'cancel-call': () => {
    stopOutgoing();
    meetings.leaveCall();
  },
  'answer-call': (t) => S.incoming && answer(S.incoming, t.dataset.video === '1'),
  'decline-call': () => S.incoming && decline(S.incoming),
  join: (t) => joinMeeting(t.dataset.meeting),
  menu: () => {
    S.menu = !S.menu;
    patchConvHead();
  },
  accept: async (t) => {
    try {
      await api('POST', `/chat/${encodeURIComponent(t.dataset.conv)}/request`, { action: 'accept' });
      await reloadConversation(t.dataset.conv);
      toast('Accepted. You can chat and call now.');
    } catch (error) {
      toast(error.message);
    }
  },
  'delete-request': async (t) => {
    if (!confirm('Delete this message request? They won’t be told.')) return;
    try {
      await api('POST', `/chat/${encodeURIComponent(t.dataset.conv)}/request`, { action: 'delete' });
      await refreshList();
      go('#/requests');
    } catch (error) {
      toast(error.message);
    }
  },
  block: async (t) => {
    const c = convInfo(t.dataset.conv);
    if (!confirm(`Block ${c.title}? They won’t be able to message or call you in this chat. They aren’t told.`)) return;
    await blockAction(t.dataset.conv, { on: true });
  },
  report: async (t) => {
    const c = convInfo(t.dataset.conv);
    const reason = prompt(`Report ${c.title} to Lyrsoft? Their recent messages in this chat are sent with your report, and they’ll be blocked.\n\nWhat’s wrong? (optional)`, '');
    if (reason === null) return;
    await blockAction(t.dataset.conv, { on: true, report: true, reason });
  },
  unblock: async (t) => {
    await blockAction(t.dataset.conv, { on: false });
    if (S.route.view === 'settings') loadBlocked();
  },
  'group-add': async (t) => {
    const conv = t.dataset.conv;
    const members = new Set(views.get(conv)?.conversation?.members || []);
    const choices = people().filter((p) => !members.has(p.email));
    if (!choices.length) return toast('Everyone you chat with is already in this group.');
    const picked = await pickDialog('Add people', choices);
    if (!picked?.length) return;
    try {
      await api('PATCH', `/chat/${encodeURIComponent(conv)}`, { add: picked });
      await reloadConversation(conv);
    } catch (error) {
      toast(error.message);
    }
  },
  'group-rename': async (t) => {
    const conv = t.dataset.conv;
    const name = prompt('Group name', convInfo(conv).title);
    if (!name?.trim()) return;
    try {
      await api('PATCH', `/chat/${encodeURIComponent(conv)}`, { name });
      await reloadConversation(conv);
    } catch (error) {
      toast(error.message);
    }
  },
  // Only for me: the chat and its messages so far disappear from my Lyr Chat; others keep theirs.
  'conv-clear': async (t) => {
    const conv = t.dataset.conv;
    S.menu = false;
    if (!confirm(`Delete this chat for you? Its messages so far disappear from your Lyr Chat; ${conv.startsWith('ws.') ? 'the team' : 'the others'} keep theirs. It comes back if someone writes again.`)) return renderMain();
    try {
      await api('PATCH', `/chat/${encodeURIComponent(conv)}/prefs`, { cleared: true });
      views.delete(conv);
      await refreshList();
      toast('Chat deleted');
      if (S.route.conv === conv) go('#/');
    } catch (error) {
      toast(error.message);
    }
  },
  // Long press on a chat in the list: its options in a sheet.
  'conv-sheet': (t) => chatSheet(t.dataset.conv),
  'conv-delete': async (t) => {
    const conv = t.dataset.conv;
    S.menu = false;
    if (!confirm(conv.startsWith('ws.') ? 'Clear every message in this channel, for everyone?' : 'Delete this chat and all its messages and files, for everyone? This can’t be undone.')) return renderMain();
    try {
      await api('DELETE', `/chat/${encodeURIComponent(conv)}`);
      views.delete(conv);
      await refreshList();
      toast(conv.startsWith('ws.') ? 'Channel cleared' : 'Chat deleted');
      go('#/');
    } catch (error) {
      toast(error.message);
    }
  },
  // Call history: anyone removes calls from their own list; the super admin can delete a call for everyone.
  'call-delete': async (t) => {
    const everyone = t.dataset.everyone === '1';
    if (everyone && !confirm('Delete this call for everyone who was on it?')) return;
    try {
      await api('DELETE', `/calls/${encodeURIComponent(t.dataset.id)}${everyone ? '?everyone=1' : ''}`);
      S.calls = (S.calls || []).filter((c) => c.id !== t.dataset.id);
      renderSide();
    } catch (error) {
      toast(error.message);
    }
  },
  'calls-clear': async () => {
    if (!confirm('Clear your whole call history?')) return;
    try {
      await api('DELETE', '/calls');
      S.calls = [];
      renderSide();
      toast('Call history cleared');
    } catch (error) {
      toast(error.message);
    }
  },
  'group-leave': async (t) => {
    if (!confirm('Leave this group?')) return;
    try {
      await api('POST', `/chat/${encodeURIComponent(t.dataset.conv)}/leave`);
      views.delete(t.dataset.conv);
      await refreshList();
      go('#/');
    } catch (error) {
      toast(error.message);
    }
  },
  'meet-show-call': () => meetings.showCall(),
  'group-info': (t) => groupInfoDialog(t.dataset.conv),
  'group-members': (t) => groupInfoDialog(t.dataset.conv, { members: true }),
  'conv-pref': (t) => {
    const c = convInfo(t.dataset.conv);
    const pref = t.dataset.pref;
    setPrefs(t.dataset.conv, { [pref]: !c[pref] }).then(() => toast(pref === 'archived' ? (c.archived ? 'Unarchived' : 'Archived') : c.pinned ? 'Unpinned' : 'Pinned'));
    if (pref === 'archived' && !c.archived && !isWide()) go('#/');
  },
  'conv-mute': async (t) => {
    const c = convInfo(t.dataset.conv);
    if (c.muted) return setPrefs(t.dataset.conv, { muted: null }).then(() => toast('Unmuted'));
    const choice = await choiceDialog('Mute notifications', [['8h', '8 hours'], ['1w', '1 week'], ['always', 'Always']]);
    if (choice) setPrefs(t.dataset.conv, { muted: choice }).then(() => toast('Muted'));
  },
  'join-group': async (t) => {
    try {
      const { id } = await api('POST', `/chat/join/${encodeURIComponent(t.dataset.code)}`);
      await refreshList();
      toast('You joined the group');
      go(`#/chat/${encodeURIComponent(id)}`);
    } catch (error) {
      toast(error.message);
    }
  },
};

function choiceDialog(title, choices) {
  return new Promise((resolve) => {
    const node = document.createElement('dialog');
    node.className = 'dialog lc-dialog';
    node.innerHTML = `<form method="dialog"><h2>${esc(title)}</h2><div class="lc-choices">${choices.map(([v, label], i) => `<label class="lc-row"><input type="radio" name="c" value="${esc(v)}"${i === 0 ? ' checked' : ''} /><span class="lc-row-main"><b>${esc(label)}</b></span></label>`).join('')}</div>
      <div class="row end"><button class="btn" value="cancel">Cancel</button><button class="btn primary" value="ok">OK</button></div></form>`;
    document.body.append(node);
    node.addEventListener('close', () => {
      const v = node.returnValue === 'ok' ? node.querySelector('input:checked')?.value : null;
      node.remove();
      resolve(v);
    });
    node.showModal();
  });
}

async function blockAction(conv, body) {
  try {
    const result = await api('POST', `/chat/${encodeURIComponent(conv)}/block`, body);
    toast(result.reported ? 'Reported and blocked. Thanks for telling us.' : result.blocked ? 'Blocked.' : 'Unblocked.');
    S.menu = false;
    await reloadConversation(conv);
    if (result.blocked && convInfo(conv).request !== 'none') go('#/');
  } catch (error) {
    toast(error.message);
  }
}

async function reloadConversation(conv) {
  const v = views.get(conv);
  if (v) await v.load().catch(() => {});
  if (v?.el) v.render();
  await refreshList();
  patchConvHead();
}

function pickDialog(title, choices) {
  return new Promise((resolve) => {
    const node = document.createElement('dialog');
    node.className = 'dialog lc-dialog';
    node.innerHTML = `<form method="dialog"><h2>${esc(title)}</h2><div class="lc-pick">${choices.map((p) => `<label class="lc-row"><input type="checkbox" value="${esc(p.email)}" />${avatarHtml(p, 'avatar lc-av')}<span class="lc-row-main"><b>${esc(p.name || p.email)}</b><small>${esc(p.email)}</small></span></label>`).join('')}</div>
      <div class="row end"><button class="btn" value="cancel">Cancel</button><button class="btn primary" value="ok">Add</button></div></form>`;
    document.body.append(node);
    node.addEventListener('close', () => {
      const picked = node.returnValue === 'ok' ? [...node.querySelectorAll('input:checked')].map((i) => i.value) : null;
      node.remove();
      resolve(picked);
    });
    node.showModal();
  });
}

// The options of one chat, for a long press on it in the list (phones have no right click or hover).
function chatSheet(conv) {
  const c = convInfo(conv);
  const node = document.createElement('dialog');
  node.className = 'dialog lc-dialog';
  const b = (act, label, extra = '', cls = '') => `<button type="button"${cls ? ` class="${cls}"` : ''} data-act="${act}" data-conv="${esc(conv)}"${extra}>${label}</button>`;
  node.innerHTML = `<div class="lc-sheet"><h2>${esc(c.title)}</h2>
    ${b('conv-mute', c.muted ? '🔔 Unmute' : '🔕 Mute notifications')}
    ${b('conv-pref', c.pinned ? '📌 Unpin chat' : '📌 Pin chat', ' data-pref="pinned"')}
    ${b('conv-pref', c.archived ? '🗄 Unarchive' : '🗄 Archive chat', ' data-pref="archived"')}
    ${c.type === 'group' ? b('group-info', 'ℹ️ Group info &amp; members') : ''}
    ${c.type === 'group' && c.isAdmin ? b('group-members', '👥 Remove members') : ''}
    ${c.type === 'group' ? b('group-leave', '🚪 Leave group') : ''}
    ${b('conv-clear', '🗑 Delete chat for me', '', 'danger')}
    ${c.canDelete ? b('conv-delete', `🗑 ${c.type === 'ws' ? 'Clear history' : c.type === 'group' ? 'Delete group for everyone' : 'Delete for everyone'}`, '', 'danger') : ''}
    <button type="button" data-close>Cancel</button></div>`;
  document.body.append(node);
  node.addEventListener('close', () => node.remove());
  // A choice runs through the normal click handler below; the sheet just closes.
  node.addEventListener('click', (e) => (e.target === node || e.target.closest('button')) && setTimeout(() => node.open && node.close()));
  node.showModal();
}

// Long press (touch): a message opens its ⋯ menu, a chat its options, a contact the edit dialog, a call
// "remove from history". The tap that ends the press is swallowed so it doesn't also open the row.
{
  let timer = 0;
  let start = null;
  let swallow = false;
  const cancel = () => {
    clearTimeout(timer);
    start = null;
  };
  const targetOf = (el) => {
    const msg = el.closest('.chat-msg');
    if (msg) return msg.querySelector('.cv-more');
    const row = el.closest('[data-conv-row]');
    if (row) return { click: () => actions['conv-sheet']({ dataset: { conv: row.dataset.convRow } }) };
    const member = el.closest('.lc-ginfo-members li');
    if (member) return member.querySelector('[data-g="remove"]');
    const contact = el.closest('.lc-contact');
    if (contact) return contact.querySelector('[data-act="edit-contact"]');
    const call = el.closest('.lc-call');
    if (call) return call.querySelector('[data-act="call-delete"]:not([data-everyone])');
    return null;
  };
  addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'touch') return;
    const target = targetOf(e.target);
    if (!target) return;
    start = { x: e.clientX, y: e.clientY };
    timer = setTimeout(() => {
      start = null;
      navigator.vibrate?.(15);
      // Click first: once `swallow` is set, the click listener below would eat this click too.
      target.click();
      swallow = true;
      setTimeout(() => (swallow = false), 800);
    }, 500);
  });
  addEventListener('pointermove', (e) => start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10 && cancel());
  for (const type of ['pointerup', 'pointercancel', 'scroll']) addEventListener(type, cancel, true);
  addEventListener('click', (e) => {
    if (!swallow) return;
    swallow = false;
    e.preventDefault();
    e.stopPropagation();
  }, true);
  addEventListener('contextmenu', (e) => targetOf(e.target) && e.preventDefault());
}

document.addEventListener('click', (event) => {
  const target = event.target.closest('[data-act], [data-click="meet-show-call"]');
  if (S.menu && !event.target.closest('.lc-menu, [data-act="menu"]')) {
    S.menu = false;
    patchConvHead();
  }
  if (!target) return;
  const name = target.dataset.act || target.dataset.click;
  if (actions[name]) {
    event.preventDefault();
    actions[name](target);
  }
});

document.addEventListener('change', (event) => {
  const range = event.target.closest?.('input[data-volume]');
  if (range) return ringer.preview(range.dataset.volume, sounds.get(range.dataset.volume));
  const select = event.target.closest?.('select[data-sound]');
  if (!select) return;
  sounds.set(select.dataset.sound, select.value);
  ringer.preview(select.dataset.sound, select.value);
});
document.addEventListener('input', (event) => {
  const range = event.target.closest?.('input[data-volume]');
  if (range) {
    sounds.setVolume(range.dataset.volume, Number(range.value) / 100);
    const label = range.parentElement.querySelector('b');
    if (label) label.textContent = `${range.value}%`;
    return;
  }
  const t = event.target.closest('[data-input]');
  if (!t) return;
  if (t.dataset.input === 'search') {
    S.search = t.value;
    patchList();
  }
  if (t.dataset.input === 'contact-search') {
    S.contactQuery = t.value;
    const list = app.querySelector('.lc-contacts');
    if (list) list.innerHTML = contactsListHtml();
  }
  if (t.dataset.input === 'new-query') {
    S.newQuery = t.value;
    S.notFound = null;
    const list = app.querySelector('.lc-side .lc-list');
    // Re-render the lists without touching the input being typed in.
    if (list) {
      const tmp = document.createElement('div');
      tmp.innerHTML = newChatHtml();
      list.replaceWith(tmp.querySelector('.lc-list'));
      app.querySelector('.lc-invite')?.remove();
    }
  }
});

document.addEventListener('submit', async (event) => {
  const form = event.target.closest('[data-form]');
  if (!form) return;
  event.preventDefault();
  if (form.dataset.form === 'new-chat') return openDm(new FormData(form).get('to'));
  if (form.dataset.form === 'new-group') {
    const data = new FormData(form);
    const members = data.getAll('m');
    if (!members.length) return toast('Pick at least one person.');
    try {
      const group = await api('POST', '/chat/groups', { name: data.get('name'), members });
      await refreshList();
      go(`#/chat/${encodeURIComponent(group.id)}`);
    } catch (error) {
      toast(error.message);
    }
  }
});

// Not before sign-in: the sign-in screen stays put (e.g. Android back changing the hash), start() routes.
window.addEventListener('hashchange', () => S.me && route());
showAndroidAppBar({ top: true });
ripples();
window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  S.installEvent = event;
  if (S.route.view === 'settings') renderSide();
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !S.me) return;
  refreshList();
  if (S.incoming) ringer.ring();
  pollRinging();
});

// The service worker forwards pushes while the app is open, and notification taps.
navigator.serviceWorker?.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'open' && data.hash) location.hash = data.hash;
  if (data.type === 'push') {
    const push = data.data || {};
    if (push.type === 'call') pollRinging();
    if (push.type === 'call-end' && S.incoming?.id === push.callId) pollRinging();
    if (push.type === 'message') {
      refreshList();
      const open = S.route.view === 'chat' && S.route.conv === push.conv;
      if (!open) toast(`${push.title}: ${push.body}`);
    }
  }
});

// ------------------------------------------------------------------ start

function signInScreen() {
  const screen = document.createElement('div');
  screen.className = 'lc-signin';
  app.replaceChildren(screen);
  showSignIn(screen, () => {
    keepTokens();
    screen.remove();
    start();
  });
  const intro = document.createElement('div');
  intro.className = 'lc-signin-intro';
  intro.innerHTML = '<img src="/brand/lyrsoft-mark.svg" alt="" width="56" height="56" /><h1>Lyr Chat</h1><p>Free messages, voice and video calls with anyone on Lyrsoft.</p>';
  // Adding an account: the ones already on this device are a tap away.
  const saved = savedAccounts();
  if (saved.length) {
    intro.insertAdjacentHTML('beforeend', `<div class="lc-signin-accounts"><p class="muted small">Adding another account. Google may pick the account you’re already signed in to: choose <b>Use another account</b> there, or sign in with email.</p>${saved.map((a) => `<button type="button" class="btn small" data-act="switch-account" data-email="${esc(a.email)}">↩ Back to ${esc(a.email)}</button>`).join('')}</div>`);
  }
  screen.prepend(intro);
}

let started = false;
async function start() {
  try {
    S.me = await api('GET', '/me');
  } catch (error) {
    app.innerHTML = `<div class="lc-empty"><p>${esc(error.message)}</p><button class="btn" onclick="location.reload()">Try again</button></div>`;
    return;
  }
  keepTokens();
  await refreshList();
  loadBook();
  loadOfficial();
  // Joined through someone's Lyr Chat invite link: count it for them, then get my own link.
  claimReferral(authFetch, 'lyrsoft')
    .then((done) => done?.referred && toast(`Welcome! You joined through ${done.by}’s link.`))
    .finally(loadAffiliate);
  if (Native) enableNativePush(false).then(() => S.route.view === 'settings' && renderSide());
  else {
    S.push = !('PushManager' in window) || !('Notification' in window) ? 'unsupported' : Notification.permission;
    swRegistration();
    if (S.push === 'granted') enablePush(false);
  }
  await route();
  if (!started) {
    started = true;
    setInterval(() => !document.hidden && refreshList(), POLL_LIST_MS);
    setInterval(pollRinging, POLL_RING_MS);
    pollRinging();
  }
}

if (!getTokens()) signInScreen();
else start();
