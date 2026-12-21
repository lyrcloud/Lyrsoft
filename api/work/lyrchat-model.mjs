// Lyr Chat (lyrsoft.com/chat/): the rules behind message requests, blocking, ringing calls and push
// notifications. Pure functions, used by collab.mjs and push.mjs and tested in lyrchat-model.test.mjs.
import { createECDH, createHmac, timingSafeEqual } from 'node:crypto';

export const DM_REQUESTS_PER_DAY = 30; // new chats with strangers per person per day
export const CALL_RING_MS = 45_000; // a call rings this long before it counts as missed
export const PUSH_SUBSCRIPTIONS_MAX = 10; // devices per person
export const REPORT_MESSAGES = 20; // recent messages attached to a report

// ------------------------------------------------------------------ message requests
//
// A DM between people who don't share a workspace starts as a request: meta.request =
// { from, to, status: 'pending' | 'accepted' | 'blocked', at, masked }. The sender can write; the
// receiver sees it under Message requests and accepts (or replies, which accepts), deletes or blocks.
// `masked` means the sender found them by phone number: until they accept, the sender never sees
// the receiver's email, only their first name and the number.

export function requestState(meta, email) {
  const r = meta?.request;
  if (!r || r.status === 'accepted') return 'none';
  if (r.status === 'blocked') return 'blocked';
  return r.to === email ? 'incoming' : 'outgoing';
}

// Can `email` post in this DM? Returns null or the reason they can't.
export function postBlocked(meta, email, blocked) {
  if (blocked) return 'You can’t message this person.';
  const state = requestState(meta, email);
  if (state === 'blocked') return 'You can’t message this person.';
  return null;
}

// Calls need an accepted chat (or a co-worker DM, which never had a request).
export const canCall = (meta, email, blocked) => !blocked && requestState(meta, email) === 'none';

// Who to hide from whom: { email, alias } when `viewer` mustn't see the other member's address.
export function maskFor(meta, viewer) {
  const r = meta?.request;
  // Support chats (from Lyrbot on the Lyr sites) keep the support account's email hidden for good.
  if (!r?.masked || r.from !== viewer || (r.status === 'accepted' && !r.support)) return null;
  return { email: r.to, alias: `peer.${meta.conv || 'dm'}` };
}

// Replaces an email everywhere in an API response (keys and values).
export function maskJson(value, mask) {
  if (!mask) return value;
  return JSON.parse(JSON.stringify(value).split(mask.email).join(mask.alias));
}

// Lyrbot on Lyrcloud, Lyrpay, Lyrshop, Lyrtrip, lyrsoft.com and mrshihab.com links to
// lyrsoft.com/chat/#/new?to=support&site=<Site>: a chat with the support account, titled for that site.
export const SUPPORT_SITES = ['Lyrsoft', 'Lyrcloud', 'Lyrpay', 'Lyrshop', 'Lyrtrip', 'Lyr Chat', 'mrshihab.com'];
export const supportSite = (site) => SUPPORT_SITES.find((s) => s.toLowerCase() === String(site || '').trim().toLowerCase()) || 'Lyrsoft';

// Official accounts: one per Lyr project, like a verified business account. Each visitor gets a separate
// chat with each project (dm id from the visitor and "official:<id>"), shown with the project's name and
// a verified mark. Lyrsoft's support account answers them all; to it the chat reads "<visitor> · <project>".
export const LYRCHAT_APP_URL = 'https://lyrsoft.com/download/lyrchat.apk';
export const OFFICIAL_ACCOUNTS = [
  { id: 'lyrsoft', logo: '/brand/official/lyrsoft.svg', name: 'Lyrsoft', site: 'Lyrsoft', url: 'https://lyrsoft.com', about: 'Web, mobile and cloud development, and the Lyrsoft app.' },
  { id: 'lyrchat', logo: '/brand/official/lyrchat.png', name: 'Lyr Chat', site: 'Lyr Chat', url: 'https://lyrsoft.com/chat/', about: 'Help with Lyr Chat: chats, calls and the app.' },
  { id: 'lyrcloud', logo: '/brand/official/lyrcloud.svg', name: 'Lyrcloud', site: 'Lyrcloud', url: 'https://www.lyrcloud.com', about: 'Domains, DNS, websites and edge hosting.' },
  { id: 'lyrpay', logo: '/brand/official/lyrpay.svg', name: 'Lyrpay', site: 'Lyrpay', url: 'https://lyrpay.com', about: 'Payments, balances and payouts.' },
  { id: 'lyrshop', logo: '/brand/official/lyrshop.svg', name: 'Lyrshop', site: 'Lyrshop', url: 'https://lyrshop.com', about: 'Orders, products and deliveries.' },
  { id: 'lyrtrip', logo: '/brand/official/lyrtrip.png', name: 'Lyrtrip', site: 'Lyrtrip', url: 'https://lyrtrip.com', about: 'Trips, flights and bookings.' },
  { id: 'mrshihab', logo: '/brand/official/mrshihab.jpg', name: 'mrshihab.com', site: 'mrshihab.com', url: 'https://mrshihab.com', about: 'Questions about mrshihab.com.' },
];
export const officialAccount = (site) => {
  const s = String(site || '').trim().toLowerCase();
  return OFFICIAL_ACCOUNTS.find((a) => a.id === s || a.site.toLowerCase() === s || a.name.toLowerCase() === s) || OFFICIAL_ACCOUNTS[0];
};
export const officialOf = (meta) => (meta?.request?.official ? OFFICIAL_ACCOUNTS.find((a) => a.id === meta.request.official) || null : null);
// The official account's first message in a new chat: what happens next, and the app for quick replies.
export const officialWelcome = (account, inApp = false) =>
  `👋 Hi! This is the official ${account.name} account on Lyr Chat. Tell us how we can help and our team will reply right here.` +
  (inApp ? '' : `\n\n📱 Get our replies instantly with the Lyr Chat app (free messages and calls): ${LYRCHAT_APP_URL}`);

// ------------------------------------------------------------------ calls
//
// CALL#<id> META = { callId, conv, convType, meetingId, from, fromName, video, members (everyone but
// the caller), status: 'ringing' | 'answered' | 'missed' | 'declined' | 'ended', startedAt,
// answeredAt?, endedAt?, answeredBy: [], declinedBy: [] }.

export const callRinging = (call, now = Date.now()) => call?.status === 'ringing' && now - Date.parse(call.startedAt) < CALL_RING_MS;

// Is this call ringing for `email` right now?
export const ringsFor = (call, email, now = Date.now()) =>
  callRinging(call, now) && call.from !== email && call.members.includes(email) && !call.declinedBy?.includes(email) && !call.answeredBy?.includes(email);

export function answerCall(call, email, at) {
  if (!call.members.includes(email)) throw new Error('That call isn’t for you.');
  if (!['ringing', 'answered'].includes(call.status)) throw new Error(call.status === 'missed' ? 'The call ended before you answered.' : 'This call has ended.');
  return { ...call, status: 'answered', answeredAt: call.answeredAt || at, answeredBy: [...new Set([...(call.answeredBy || []), email])] };
}

export function declineCall(call, email) {
  if (!call.members.includes(email)) throw new Error('That call isn’t for you.');
  const declinedBy = [...new Set([...(call.declinedBy || []), email])];
  // A DM call (one person rung) is over once they decline; a group call keeps ringing the others.
  const everyone = call.members.every((m) => declinedBy.includes(m));
  return { ...call, declinedBy, status: call.status === 'ringing' && everyone ? 'declined' : call.status };
}

// Hanging up: before anyone answered it's a missed call; after, the call has ended.
export function endCall(call, at) {
  if (['missed', 'declined', 'ended'].includes(call.status)) return call;
  return { ...call, status: call.status === 'answered' ? 'ended' : 'missed', endedAt: at };
}

export const durationText = (seconds) => {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
};

// The line a finished DM call leaves in the chat.
export function callSummary(call) {
  const kind = call.video ? 'Video call' : 'Voice call';
  if (call.status === 'missed') return `Missed ${kind.toLowerCase()}`;
  if (call.status === 'declined') return `${kind} declined`;
  if (call.status === 'ended' && call.answeredAt && call.endedAt) return `${kind} · ${durationText((Date.parse(call.endedAt) - Date.parse(call.answeredAt)) / 1000)}`;
  return kind;
}

// One call in someone's Calls tab.
export function callLogEntry(call, me) {
  const outgoing = call.from === me;
  const missed = !outgoing && (call.status === 'missed' || (call.status !== 'ringing' && !call.answeredBy?.includes(me) && !call.declinedBy?.includes(me) && call.convType === 'dm'));
  return {
    id: call.callId,
    conv: call.conv,
    convType: call.convType,
    video: Boolean(call.video),
    direction: outgoing ? 'outgoing' : 'incoming',
    status: call.status,
    missed,
    declined: Boolean(call.declinedBy?.includes(me)) || (outgoing && call.status === 'declined'),
    startedAt: call.startedAt,
    durationSec: call.answeredAt && call.endedAt ? Math.round((Date.parse(call.endedAt) - Date.parse(call.answeredAt)) / 1000) : null,
  };
}

// A notification's "Decline" button works without the app open: the push carries this token.
export const callToken = (secret, callId, email) => createHmac('sha256', String(secret)).update(`call:${callId}:${email}`).digest('base64url').slice(0, 32);
export function validCallToken(secret, callId, email, token) {
  const expected = Buffer.from(callToken(secret, callId, email));
  const given = Buffer.from(String(token || ''));
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// ------------------------------------------------------------------ push notifications

// VAPID keys (P-256) derived from the app secret, so no extra secret has to be kept anywhere.
const P256_ORDER = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');
export function vapidKeysFrom(secret) {
  for (let i = 0; i < 16; i += 1) {
    const d = createHmac('sha256', String(secret)).update(`lyrsoft-vapid-${i}`).digest();
    const n = BigInt(`0x${d.toString('hex')}`);
    if (n === 0n || n >= P256_ORDER) continue;
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(d);
    return { publicKey: ecdh.getPublicKey().toString('base64url'), privateKey: d.toString('base64url') };
  }
  throw new Error('Couldn’t derive push keys.');
}

// A browser's push subscription, as PushSubscription.toJSON() gives it.
export function cleanSubscription(sub) {
  const endpoint = String(sub?.endpoint || '');
  const { p256dh, auth } = sub?.keys || {};
  if (!/^https:\/\/[^\s]{10,800}$/.test(endpoint)) throw new Error('That isn’t a push subscription.');
  if (!/^[\w-]{40,200}$/.test(String(p256dh || '')) || !/^[\w-]{10,60}$/.test(String(auth || ''))) throw new Error('That push subscription has no keys.');
  return { endpoint, keys: { p256dh: String(p256dh), auth: String(auth) } };
}

// What a new message's notification says. Requests say so; groups show who wrote.
export function messagePush({ conv, meta, author, snippet, request }) {
  const group = meta.type === 'group';
  return {
    type: 'message',
    conv,
    title: request ? `Message request from ${author}` : group ? meta.title : author,
    body: (group ? `${author}: ` : '') + (snippet || 'Sent you a message'),
    tag: `conv-${conv}`,
    url: request ? '/chat/#/requests' : `/chat/#/chat/${encodeURIComponent(conv)}`,
  };
}

// ------------------------------------------------------------------ your Contacts on Lyr Chat
//
// Lyr Chat shows which people in your Lyrsoft Contacts are on Lyrsoft, like a phone's messaging app
// does with its address book. A contact matches by an email that has an account, or by a mobile number
// someone verified (written with its country code, or without it when exactly one account fits).
// Phone matches never reveal the account's email. Numbers checked per person per day are capped, so
// importing contacts can't be used to sweep numbers.

export const ADDRESS_BOOK_PHONES_PER_DAY = 20_000;
export const ADDRESS_BOOK_CACHE_MS = 6 * 3600_000;

export const bookVersion = (contacts) => `${contacts.length}:${contacts.reduce((max, c) => (String(c.updatedAt || '') > max ? String(c.updatedAt) : max), '')}`;

export function matchAddressBook(contacts, profiles, me, { phones = true } = {}) {
  const byEmail = new Map();
  const byE164 = new Map();
  const byTail = new Map();
  const verified = [];
  for (const p of profiles) {
    if (!p?.email || p.disabled || p.email === me) continue;
    byEmail.set(String(p.email).toLowerCase(), p);
    if (p.phoneVerified && typeof p.phone === 'string') {
      byE164.set(p.phone, p);
      verified.push(p);
      const tail = p.phone.replace(/\D/g, '').slice(-10);
      byTail.set(tail, byTail.has(tail) ? null : p); // null: more than one account fits
    }
  }
  const matches = [];
  let phonesChecked = 0;
  for (const c of contacts) {
    let found = null;
    for (const e of c.emails || []) {
      const p = byEmail.get(String(e.value || '').trim().toLowerCase());
      if (p) {
        found = { id: c.id, via: 'email', account: p.email, value: e.value };
        break;
      }
    }
    if (!found && phones) {
      for (const ph of c.phones || []) {
        const raw = String(ph.value || '').trim();
        const digits = raw.replace(/\D/g, '');
        if (digits.length < 7 || digits.length > 15) continue;
        phonesChecked += 1;
        let p = null;
        if (/^(\+|00)/.test(raw)) p = byE164.get(`+${raw.startsWith('00') ? digits.slice(2) : digits}`) || null;
        else {
          const tail = digits.replace(/^0+/, '').slice(-10);
          if (tail.length === 10) p = byTail.get(tail) || null;
          else if (tail.length === 9) {
            const fits = verified.filter((v) => v.phone.replace(/\D/g, '').endsWith(tail));
            p = fits.length === 1 ? fits[0] : null;
          }
        }
        if (p) {
          found = { id: c.id, via: 'phone', account: p.email, value: raw, firstName: String(p.name || '').trim().split(/\s+/)[0] || '' };
          break;
        }
      }
    }
    if (found) matches.push(found);
  }
  return { matches, phonesChecked };
}

// ------------------------------------------------------------------ native push (the Lyr Chat phone app)
//
// The Android and iOS apps get pushes through Firebase Cloud Messaging (HTTP v1). The same payloads as
// Web Push become FCM messages: a notification people see (messages, calls, missed calls) plus data the
// app uses when it's tapped. A call's "it stopped ringing" is data only.

export const cleanNativeToken = (token) => {
  const t = String(token || '').trim();
  if (!/^[\w:.-]{20,4096}$/.test(t)) throw new Error('That isn’t a device token.');
  return t;
};

export function fcmMessage(token, p, { ttl = 3600, urgency = 'normal' } = {}) {
  const visible = Boolean(p.title && (p.type !== 'call-end' || p.missed));
  // Android gets data only: the app shows the notification itself (calls full screen, ringing with the
  // ringtone picked in Settings until answered, declined or ended), also while Lyr Chat is closed.
  const data = Object.fromEntries(Object.entries({
    type: p.type, url: p.url, conv: p.conv, callId: p.callId, tag: p.tag, video: p.video, missed: p.missed,
    title: visible ? String(p.title).slice(0, 200) : '', body: visible ? String(p.body || '').slice(0, 500) : '',
    email: p.type === 'call' ? p.email : '', token: p.type === 'call' ? p.token : '',
  })
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => [k, String(v)]));
  // Calls and messages are delivered straight away, even when the phone is idle.
  const message = { token, data, android: { priority: urgency === 'high' || p.type === 'message' ? 'HIGH' : 'NORMAL', ttl: `${Math.max(0, Math.round(ttl))}s` } };
  message.apns = visible
    ? { headers: { 'apns-priority': urgency === 'high' ? '10' : '5' }, payload: { aps: { alert: { title: data.title, body: data.body || '' }, sound: 'default', 'thread-id': p.tag || 'lyrchat' } } }
    : { headers: { 'apns-priority': '5', 'apns-push-type': 'background' }, payload: { aps: { 'content-available': 1 } } };
  return { message };
}

// ------------------------------------------------------------------ groups: admins, settings, invite links
//
// A group's META carries admins (emails), description and settings:
//   { adminsOnly: only admins send messages, lockInfo: only admins change the name, description and
//     pinned messages, membersAdd: members (not only admins) may add people (on by default) }.
// The person who made a group is its first admin. Groups made before admins existed treat their maker
// as admin; when the last admin leaves, the longest-standing member takes over (as WhatsApp does).

export const GROUP_DESCRIPTION_MAX = 1000;
export const PINS_MAX = 3;
export const FORWARD_TARGETS_MAX = 5;

export function groupAdmins(meta) {
  const members = meta?.members || [];
  const listed = (meta?.admins || (meta?.createdBy ? [meta.createdBy] : [])).filter((e) => members.includes(e));
  return listed.length || !members.length ? listed : [members[0]];
}

export const isGroupAdmin = (meta, email, role) => role === 'superadmin' || groupAdmins(meta).includes(email);
export const groupSettings = (meta) => ({ adminsOnly: Boolean(meta?.settings?.adminsOnly), lockInfo: Boolean(meta?.settings?.lockInfo), membersAdd: meta?.settings?.membersAdd !== false });
export const canSendInGroup = (meta, email, role) => meta?.type !== 'group' || !groupSettings(meta).adminsOnly || isGroupAdmin(meta, email, role);
export const canEditGroupInfo = (meta, email, role) => meta?.type !== 'group' || !groupSettings(meta).lockInfo || isGroupAdmin(meta, email, role);
export const canAddToGroup = (meta, email, role) => groupSettings(meta).membersAdd || isGroupAdmin(meta, email, role);

export function cleanSettings(value, current = {}) {
  const out = { ...groupSettings({ settings: current }) };
  for (const k of ['adminsOnly', 'lockInfo', 'membersAdd']) if (value && k in value) out[k] = Boolean(value[k]);
  return out;
}

export function cleanDescription(value) {
  const text = String(value ?? '').replace(/\r\n/g, '\n').trim();
  if (text.length > GROUP_DESCRIPTION_MAX) throw new Error(`Keep the description under ${GROUP_DESCRIPTION_MAX} characters.`);
  return text;
}

// The group after someone leaves or is removed: admins hand over if none are left.
export function withoutMember(meta, email) {
  const members = meta.members.filter((e) => e !== email);
  let admins = groupAdmins(meta).filter((e) => e !== email);
  if (!admins.length && members.length) admins = [members[0]];
  return { ...meta, members, admins };
}

export function setAdmin(meta, email, on) {
  if (!meta.members.includes(email)) throw new Error('They aren’t in this group.');
  const admins = new Set(groupAdmins(meta));
  if (on) admins.add(email);
  else {
    admins.delete(email);
    if (!admins.size) throw new Error('A group needs at least one admin. Make someone else admin first.');
  }
  return { ...meta, admins: [...admins] };
}

export const INVITE_CODE_RE = /^[A-Za-z0-9_-]{22}$/;

// ------------------------------------------------------------------ pinned messages

export function togglePin(pins, message, on) {
  const list = (pins || []).filter((p) => p.id !== message.id);
  if (!on) return list;
  return [{ id: message.id, at: message.createdAt, authorEmail: message.authorEmail, snippet: String(message.body || (message.poll ? `📊 ${message.poll.question}` : message.attachments?.length ? `📎 ${message.attachments[0].name}` : '')).replace(/\s+/g, ' ').slice(0, 120) }, ...list].slice(0, PINS_MAX);
}

// ------------------------------------------------------------------ polls

export const POLL_OPTIONS_MAX = 12;

export function cleanPoll(value) {
  const question = String(value?.question || '').replace(/\s+/g, ' ').trim();
  if (!question) throw new Error('Ask a question.');
  if (question.length > 300) throw new Error('Keep the question under 300 characters.');
  const seen = new Set();
  const options = (Array.isArray(value?.options) ? value.options : [])
    .map((o) => String(o || '').replace(/\s+/g, ' ').trim().slice(0, 100))
    .filter((o) => o && !seen.has(o.toLowerCase()) && seen.add(o.toLowerCase()));
  if (options.length < 2) throw new Error('Give at least two different options.');
  if (options.length > POLL_OPTIONS_MAX) throw new Error(`A poll can have up to ${POLL_OPTIONS_MAX} options.`);
  return { question, options, multiple: Boolean(value?.multiple), votes: {} };
}

// votes: { email: [optionIndex] }. Picking replaces your choice (or toggles, in a multiple-answer poll).
export function votePoll(poll, email, choices) {
  const picked = [...new Set((Array.isArray(choices) ? choices : [choices]).map(Number))].filter((i) => Number.isInteger(i) && i >= 0 && i < poll.options.length);
  if (!poll.multiple && picked.length > 1) throw new Error('Pick one option.');
  const votes = { ...(poll.votes || {}) };
  if (picked.length) votes[email] = picked;
  else delete votes[email];
  return { ...poll, votes };
}

export function pollOut(poll, me, nameOf = (e) => e) {
  const votes = poll.votes || {};
  const voters = Object.keys(votes);
  return {
    question: poll.question,
    multiple: Boolean(poll.multiple),
    total: voters.length,
    options: poll.options.map((text, i) => {
      const who = voters.filter((e) => votes[e].includes(i));
      return { text, count: who.length, mine: who.includes(me), voters: who.slice(0, 20).map(nameOf) };
    }),
  };
}

// ------------------------------------------------------------------ my own chat settings
//
// CHATPREF#<email> <conv> = { muted: 'always' | iso until | null, archived, pinned, clearedAt }. Muted chats don't
// notify; archived ones move under Archived until a new message comes in (unless still muted).
// { cleared: true } is "Delete chat for me": messages up to now are hidden from me only, and the chat
// leaves my list until someone writes again (it also stops being pinned or archived).

export const MUTE_FOR = { '8h': 8 * 3600_000, '1w': 7 * 864e5, always: null };

export function cleanPrefs(value, current = {}, now = Date.now()) {
  const out = { muted: current.muted || null, archived: Boolean(current.archived), pinned: Boolean(current.pinned), clearedAt: current.clearedAt || null };
  if (value && 'muted' in value) {
    const m = value.muted;
    if (!m) out.muted = null;
    else if (m === 'always') out.muted = 'always';
    else if (MUTE_FOR[m]) out.muted = new Date(now + MUTE_FOR[m]).toISOString();
    else throw new Error('Mute for 8 hours, a week or always.');
  }
  if (value && 'archived' in value) out.archived = Boolean(value.archived);
  if (value && 'pinned' in value) out.pinned = Boolean(value.pinned);
  if (value?.cleared) Object.assign(out, { clearedAt: new Date(now).toISOString(), pinned: false, archived: false });
  return out;
}

// Hidden from my list after "Delete chat for me", until a newer message arrives.
export const clearedForMe = (prefs, lastMessageAt) => Boolean(prefs?.clearedAt && !(String(lastMessageAt || '') > prefs.clearedAt));

export const isMuted = (prefs, now = Date.now()) => Boolean(prefs?.muted && (prefs.muted === 'always' || Date.parse(prefs.muted) > now));
