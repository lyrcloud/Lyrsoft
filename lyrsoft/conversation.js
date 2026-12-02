// One conversation's messages and composer, Messenger-style: replies, reactions, edit and unsend,
// photos and files, voice messages, emoji, "typing…", "Seen" and "Active now". WhatsApp-style extras:
// polls, forwarding (to up to 5 chats), starred and pinned messages, delete for me, admins-only groups,
// Save to Lyr Drive, and sharing a message outside (the phone's share sheet, Slack, Teams, Discord,
// Google Chat through Connections). Used by the Messages page (chat.js) and
// the chat panel in calls (meet.js): mount(element) draws it into any element and keeps it live with
// polling (only what's new or changed since the last poll). Its events use data-cv attributes, so they
// never mix with the app's own data-click handlers.
import { openCamera } from './camera.js';
import { icon } from './icons.js';

const POLL_MS = 3000;
const TYPING_PING_MS = 3000;
const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];
const EMOJI = '😀 😁 😂 🤣 😊 😍 😘 😎 🤔 😅 😉 🙂 🙃 😢 😭 😡 😮 😴 🥳 🤩 👍 👎 👏 🙌 🙏 💪 👋 🤝 ✌️ 👌 ❤️ 🧡 💛 💚 💙 💜 🔥 ⭐ ✨ 🎉 🎂 ☕ 🍕 🚀 ✅ ❌ ⚠️ 📌 📎 📅 💡 💯'.split(' ');
const IMAGE_RE = /^image\/(jpeg|png|gif|webp|heic|heif|avif)$/;
const AUDIO_RE = /^audio\//;
const VIDEO_RE = /^video\/(mp4|webm|quicktime|ogg|3gpp)$/;
const VOICE_TYPES = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm', 'audio/ogg;codecs=opus'];
const clock = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;

const sizeText = (bytes) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);
const ago = (iso) => {
  const minutes = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (minutes < 2) return 'Active now';
  if (minutes < 60) return `Active ${minutes}m ago`;
  if (minutes < 24 * 60) return `Active ${Math.round(minutes / 60)}h ago`;
  return `Active ${Math.round(minutes / 1440)}d ago`;
};

export class ConversationView {
  // onCall(video) and onJoinMeeting(meetingId), when given (Lyr Chat), turn call and meeting messages
  // into Call back / Join buttons; otherwise meetings link to #/meet/<id>.
  constructor({ id, api, esc, toast, initial, getMe, onUpdate = () => {}, onNewMessage = () => {}, onCall = null, onJoinMeeting = null }) {
    Object.assign(this, { id, api, esc, toast, initial, getMe, onUpdate, onNewMessage, onCall, onJoinMeeting });
    this.voice = null; // a voice message being recorded: { rec, stream, chunks, started, timer }
    this.messages = [];
    this.conversation = null;
    this.typing = [];
    this.reads = {};
    this.active = {};
    this.serverTime = null;
    this.draft = '';
    this.replyTo = null; // message being replied to
    this.editing = null; // own message being edited
    this.menuFor = null; // message id whose action menu is open
    this.emojiOpen = false;
    this.pending = []; // uploaded files waiting to be sent: { key, name, type, size, preview }
    this.uploading = 0;
    this.sending = false;
    this.el = null;
    this.timer = null;
    this.lastTypingPing = 0;
  }

  path(suffix = '') {
    return `/chat/${encodeURIComponent(this.id)}${suffix}`;
  }

  // ---------------------------------------------------------------- data

  async load() {
    const data = await this.api('GET', this.path('/messages'));
    this.apply(data, true);
  }

  apply(data, replace = false) {
    this.serverTime = data.serverTime;
    this.conversation = data.conversation;
    this.typing = data.typing || [];
    this.reads = data.reads || {};
    this.active = data.active || {};
    if (replace) {
      this.messages = data.messages.filter((m) => !m.hidden);
      return false;
    }
    let fresh = false;
    for (const m of data.messages) {
      const i = this.messages.findIndex((x) => x.id === m.id);
      if (m.hidden) {
        if (i !== -1) this.messages.splice(i, 1);
        continue;
      }
      if (i === -1) {
        this.messages.push(m);
        if (m.authorEmail !== this.getMe().email) fresh = true;
      } else this.messages[i] = m;
    }
    this.messages.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return fresh;
  }

  async poll() {
    if (!this.el?.isConnected || document.hidden) return;
    try {
      const data = await this.api('GET', `${this.path('/messages')}?since=${encodeURIComponent(this.serverTime || '')}`);
      const fresh = this.apply(data);
      if (data.messages.length || fresh) this.patch();
      else this.patchStatus();
      if (fresh) this.onNewMessage();
      this.onUpdate(this);
    } catch {
      // Try again next tick.
    }
  }

  // ---------------------------------------------------------------- mounting

  async mount(el) {
    this.unmountListeners();
    this.el = el;
    el.classList.add('cv');
    if (!this.conversation) {
      el.innerHTML = '<p class="loading">Loading…</p>';
      await this.load();
      if (this.el !== el) return;
    }
    this.render();
    this.listen();
    clearInterval(this.timer);
    this.timer = setInterval(() => this.poll(), POLL_MS);
    this.onUpdate(this);
  }

  unmount() {
    if (this.voice) this.stopVoice(false);
    clearInterval(this.timer);
    this.timer = null;
    this.unmountListeners();
    this.el = null;
  }

  unmountListeners() {
    if (this.el && this.handlers) for (const [type, fn] of this.handlers) this.el.removeEventListener(type, fn);
    this.handlers = null;
  }

  // ---------------------------------------------------------------- rendering

  nameOf(email) {
    if (email === this.getMe().email) return 'You';
    return this.conversation?.names?.[email] || this.messages.find((m) => m.authorEmail === email)?.authorName || email;
  }

  activeText() {
    const others = Object.entries(this.active).filter(([, at]) => at);
    if (!others.length) return '';
    if (this.conversation?.type === 'dm') return ago(others[0][1]);
    const now = others.filter(([, at]) => Date.now() - Date.parse(at) < 2 * 60000).length;
    return now ? `${now} active now` : '';
  }

  render() {
    if (!this.el) return;
    const { esc } = this;
    const blocked = this.conversation && this.conversation.canSend === false;
    this.el.innerHTML = `
      <div class="cv-pins-host">${this.pinsHtml()}</div>
      <div class="cv-messages" aria-live="polite">${this.messagesHtml()}</div>
      <div class="cv-status">${this.statusHtml()}</div>
      ${blocked ? '<p class="cv-admins-only">🔒 Only admins can send messages to this group.</p>' : `<form class="cv-compose" novalidate>
        ${this.replyTo || this.editing ? `<div class="cv-context"><span>${this.editing ? (this.editing.authorEmail === this.getMe().email ? '✎ Editing your message' : `✎ Editing ${esc(this.nameOf(this.editing.authorEmail))}’s message`) : `↩ Replying to <b>${esc(this.nameOf(this.replyTo.authorEmail))}</b>: ${esc(this.snippet(this.replyTo))}`}</span><button type="button" class="icon-btn" data-cv="cancel-context" aria-label="Cancel">✕</button></div>` : ''}
        ${this.pending.length || this.uploading ? `<div class="cv-pending">${this.pending.map((f, i) => `<span class="cv-pending-file">${f.preview ? (f.video ? `<video src="${esc(f.preview)}" muted playsinline preload="metadata"></video>` : `<img src="${esc(f.preview)}" alt="" />`) : '📎'}<small>${esc(f.name)}</small><button type="button" data-cv="unattach" data-i="${i}" aria-label="Remove ${esc(f.name)}">✕</button></span>`).join('')}${this.uploading ? `<span class="muted small">Uploading ${this.uploading}…</span>` : ''}</div>` : ''}
        ${this.emojiOpen ? `<div class="cv-emoji" role="listbox" aria-label="Emoji">${EMOJI.map((e) => `<button type="button" data-cv="emoji" data-e="${e}">${e}</button>`).join('')}</div>` : ''}
        ${this.voice ? `<div class="cv-compose-row cv-recording"><button type="button" class="icon-btn" data-cv="voice-cancel" aria-label="Cancel voice message">🗑</button><span class="cv-rec-dot" aria-hidden="true"></span><span class="cv-rec-time">${clock(Date.now() - this.voice.started)}</span><span class="muted small">Recording…</span><button type="button" class="btn primary cv-send" data-cv="voice-send" aria-label="Send voice message">➤</button></div>` : `<div class="cv-compose-row">
          <label class="icon-btn cv-attach" title="Send photos or files" aria-label="Send photos or files"><input type="file" multiple hidden data-cv-file />📎</label>
          <button type="button" class="icon-btn cv-camera" data-cv="camera" title="Take a photo or video" aria-label="Take a photo or video">${icon('camera')}</button>
          <button type="button" class="icon-btn" data-cv="emoji-toggle" title="Emoji" aria-label="Emoji">😊</button>
          ${['dm', 'group'].includes(this.conversation?.type) ? '<button type="button" class="icon-btn cv-poll-btn" data-cv="poll-new" title="Create a poll" aria-label="Create a poll">📊</button>' : ''}
          <textarea rows="1" maxlength="4000" placeholder="Aa" aria-label="Message">${esc(this.draft)}</textarea>
          ${this.draft.trim() || this.pending.length ? `<button class="btn primary cv-send" type="submit"${this.sending || this.uploading ? ' disabled' : ''} aria-label="Send">➤</button>` : this.quickButtons()}
        </div>`}
      </form>`}`;
    this.scrollToEnd();
    this.autosize();
  }

  // New or changed messages: redraw the list only, keeping the composer (and what's typed) as it is.
  patch() {
    const box = this.el?.querySelector('.cv-messages');
    if (!box) return this.render();
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
    box.innerHTML = this.messagesHtml();
    if (atBottom) box.scrollTop = box.scrollHeight;
    const pins = this.el.querySelector('.cv-pins-host');
    if (pins) pins.innerHTML = this.pinsHtml();
    // Admins-only can be switched on or off while the chat is open.
    if (Boolean(this.el.querySelector('.cv-admins-only')) !== (this.conversation?.canSend === false)) return this.render();
    this.patchStatus();
  }

  // Pinned messages, newest first; tapping one jumps to it.
  pinsHtml() {
    const pins = this.conversation?.pins || [];
    if (!pins.length) return '';
    const { esc } = this;
    const i = (this.pinIndex || 0) % pins.length;
    const p = pins[i];
    return `<div class="cv-pins"><span class="cv-pin-ico" aria-hidden="true">📌</span><button type="button" class="cv-pin-text" data-cv="jump" data-id="${esc(p.id)}"><b>${esc(this.nameOf(p.authorEmail))}</b>${esc(p.snippet || 'Pinned message')}</button>${pins.length > 1 ? `<button type="button" class="cv-pin-next" data-cv="pin-next" aria-label="Next pinned message">${i + 1}/${pins.length}</button>` : ''}</div>`;
  }

  patchStatus() {
    const node = this.el?.querySelector('.cv-status');
    if (node) node.innerHTML = this.statusHtml();
  }

  scrollToEnd() {
    const box = this.el?.querySelector('.cv-messages');
    if (box) box.scrollTop = box.scrollHeight;
  }

  autosize() {
    const input = this.el?.querySelector('.cv-compose textarea');
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
  }

  // With nothing typed: record a voice message, or send a 👍.
  quickButtons() {
    const mic = navigator.mediaDevices?.getUserMedia && window.MediaRecorder ? '<button type="button" class="cv-send quick cv-mic" data-cv="voice-start" aria-label="Record a voice message" title="Record a voice message">🎙</button>' : '';
    return `<span class="cv-send cv-quick-group">${mic}<button type="button" class="cv-send quick" data-cv="quick-like" aria-label="Send a like">👍</button></span>`;
  }

  snippet(m) {
    if (m.deleted) return 'Message unsent';
    if (m.poll) return `📊 ${m.poll.question}`;
    return (m.body || '').replace(/\s+/g, ' ').slice(0, 80) || (m.attachments?.length ? `📎 ${m.attachments.length} file${m.attachments.length === 1 ? '' : 's'}` : '');
  }

  statusHtml() {
    if (!this.typing.length) return '';
    const who = this.typing.length === 1 ? this.typing[0] : this.typing.length === 2 ? `${this.typing[0]} and ${this.typing[1]}` : `${this.typing.length} people`;
    return `<span class="cv-typing"><span class="dots"><i></i><i></i><i></i></span>${this.esc(who)} ${this.typing.length === 1 ? 'is' : 'are'} typing…</span>`;
  }

  // "Seen" under my latest message: by the other person in a DM, or by name in a group.
  seenHtml(m) {
    const me = this.getMe().email;
    const mine = [...this.messages].reverse().find((x) => x.authorEmail === me && x.kind !== 'system');
    if (!mine || mine.id !== m.id) return '';
    const seenBy = Object.entries(this.reads).filter(([email, at]) => email !== me && at && at >= m.createdAt).map(([email]) => this.nameOf(email));
    if (!seenBy.length) return '<span class="cv-seen">Sent</span>';
    return `<span class="cv-seen">${this.conversation?.type === 'dm' ? 'Seen' : `Seen by ${this.esc(seenBy.slice(0, 4).join(', '))}${seenBy.length > 4 ? ` +${seenBy.length - 4}` : ''}`}</span>`;
  }

  messagesHtml() {
    const { esc, initial } = this;
    const me = this.getMe().email;
    if (!this.messages.length) return '<p class="empty-list">No messages yet. Say hello 👋</p>';
    let lastDay = '';
    let lastAuthor = '';
    return this.messages
      .map((m) => {
        const day = new Date(m.createdAt).toDateString();
        const divider = day !== lastDay ? `<p class="chat-day">${new Date(m.createdAt).toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' })}</p>` : '';
        if (day !== lastDay) lastAuthor = '';
        lastDay = day;
        if (m.kind === 'system') {
          lastAuthor = '';
          return `${divider}<p class="chat-system" id="cv-${esc(m.id)}">${esc(m.body)}${m.canDelete ? ` <button type="button" class="cv-sys-del" data-cv="unsend" data-id="${esc(m.id)}" aria-label="Delete this notice" title="Delete">✕</button>` : ''}</p>`;
        }
        const mine = m.authorEmail === me;
        const continued = lastAuthor === m.authorEmail;
        lastAuthor = m.authorEmail;
        const time = new Date(m.createdAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
        let content;
        if (m.deleted) content = `<p class="cv-unsent">${m.deletedByAdmin ? '🚫 This message was deleted by an admin' : mine ? 'You unsent a message' : 'Message unsent'}</p>`;
        else if (m.poll) content = `${m.forwarded ? '<span class="cv-fwd">↪ Forwarded</span>' : ''}${this.pollHtml(m)}`;
        else if (m.kind === 'meeting') {
          content = `<div class="chat-meeting"><span aria-hidden="true">📹</span><span><b>Video meeting</b><small>${esc(m.body)}</small></span>${this.joinButton(m.meetingId)}</div>`;
        } else if (m.kind === 'call') {
          // A DM call's summary ("Missed voice call", "Voice call · 2:31"), or a group call to join.
          const group = this.conversation?.type !== 'dm';
          const missed = /^Missed|declined$/.test(m.body || '');
          content = `<div class="chat-call${missed ? ' missed' : ''}"><span class="chat-call-icon" aria-hidden="true">${m.video ? '📹' : '📞'}</span><span><b>${esc(m.body)}</b><small>${m.video ? 'Video' : 'Voice'}</small></span>${group ? this.joinButton(m.meetingId) : this.onCall ? `<button type="button" class="btn small" data-cv="call-back" data-video="${m.video ? '1' : '0'}">Call back</button>` : ''}</div>`;
        } else {
          const images = m.attachments.filter((a) => IMAGE_RE.test(a.type));
          const voices = m.attachments.filter((a) => AUDIO_RE.test(a.type));
          const videos = m.attachments.filter((a) => VIDEO_RE.test(a.type));
          const files = m.attachments.filter((a) => !IMAGE_RE.test(a.type) && !AUDIO_RE.test(a.type) && !VIDEO_RE.test(a.type));
          const via = mine && / via (.+)$/.exec(m.authorName || '');
          content = `
            ${m.forwarded ? '<span class="cv-fwd">↪ Forwarded</span>' : ''}${via ? `<span class="cv-fwd">via ${esc(via[1])}</span>` : ''}
            ${m.replyTo ? `<a class="cv-quote" href="#" data-cv="jump" data-id="${esc(m.replyTo.id)}"><b>${esc(this.nameOf(m.replyTo.authorEmail))}</b>${esc(m.replyTo.snippet)}</a>` : ''}
            ${images.length ? `<div class="cv-images n${Math.min(images.length, 3)}">${images.map((a) => `<a href="${esc(a.url)}" target="_blank" rel="noopener"><img src="${esc(a.url)}" alt="${esc(a.name)}" loading="lazy" /></a>`).join('')}</div>` : ''}
            ${videos.map((a) => `<div class="cv-video"><video controls playsinline preload="metadata" src="${esc(a.url)}"></video></div>`).join('')}
            ${voices.map((a) => `<div class="cv-voice"><span aria-hidden="true">🎙</span><audio controls preload="metadata" src="${esc(a.url)}"></audio></div>`).join('')}
            ${files.map((a) => `<a class="cv-file" href="${esc(a.download)}" target="_blank" rel="noopener"><span aria-hidden="true">📄</span><span><b>${esc(a.name)}</b><small>${sizeText(a.size)}</small></span></a>`).join('')}
            ${m.body ? `<p>${esc(m.body).replace(/https:\/\/[^\s<]+[^\s<.,;:!?)]/g, (url) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`)}</p>` : ''}`;
        }
        const bigEmoji = !m.deleted && m.kind === 'text' && !m.attachments.length && !m.replyTo && /^(\p{Extended_Pictographic}|️|‍|\s){1,8}$/u.test(m.body || '');
        return `${divider}
          <div class="chat-msg${mine ? ' mine' : ''}${continued ? ' continued' : ''}" id="cv-${esc(m.id)}" data-id="${esc(m.id)}">
            ${mine ? '' : m.official && this.conversation?.officialLogo
              ? `<span class="avatar small cv-official-av" title="${esc(m.authorName)}">${continued ? '' : `<img src="${esc(this.conversation.officialLogo)}" alt="" />`}</span>`
              : `<span class="avatar small" title="${esc(m.authorEmail)}">${continued ? '' : initial(m.authorName || m.authorEmail)}</span>`}
            <div class="cv-bubble-wrap">
              ${!mine && !continued && this.conversation?.type !== 'dm' ? `<span class="chat-author">${esc(m.authorName || m.authorEmail)}</span>` : ''}
              <div class="cv-line">
                <div class="chat-bubble${bigEmoji ? ' big-emoji' : ''}${m.deleted ? ' unsent' : ''}" title="${esc(new Date(m.createdAt).toLocaleString())}">
                  ${content}
                  <time>${m.starred ? '★ ' : ''}${(this.conversation?.pins || []).some((p) => p.id === m.id) ? '📌 ' : ''}${m.editedAt && !m.deleted ? 'Edited · ' : ''}${time}</time>
                </div>
                ${m.deleted || (m.kind !== 'text' && !m.canDelete) ? '' : `<button type="button" class="cv-more" data-cv="menu" data-id="${esc(m.id)}" aria-label="Message actions">⋯</button>`}
              </div>
              ${m.reactions.length ? `<div class="cv-reactions">${m.reactions.map((r) => `<button type="button" class="cv-reaction${r.mine ? ' mine' : ''}" data-cv="react" data-id="${esc(m.id)}" data-e="${r.emoji}" title="${esc(r.names.join(', '))}">${r.emoji}${r.count > 1 ? ` ${r.count}` : ''}</button>`).join('')}</div>` : ''}
              ${this.menuFor === m.id ? this.menuHtml(m, mine) : ''}
              ${mine ? this.seenHtml(m) : ''}
            </div>
          </div>`;
      })
      .join('');
  }

  pollHtml(m) {
    const { esc } = this;
    const p = m.poll;
    const top = Math.max(1, ...p.options.map((o) => o.count));
    return `<div class="cv-poll">
      <b class="cv-poll-q">📊 ${esc(p.question)}</b>
      <small class="cv-poll-hint">${p.multiple ? 'Select one or more' : 'Select one'}</small>
      ${p.options.map((o, i) => `<button type="button" class="cv-poll-opt${o.mine ? ' mine' : ''}" data-cv="vote" data-id="${esc(m.id)}" data-i="${i}" title="${esc(o.voters.join(', '))}">
        <span class="cv-poll-check" aria-hidden="true">${o.mine ? '✓' : ''}</span><span class="cv-poll-text">${esc(o.text)}</span><span class="cv-poll-count">${o.count || ''}</span>
        <i class="cv-poll-bar" style="width:${Math.round((o.count / top) * 100)}%"></i></button>`).join('')}
      <small class="cv-poll-total">${p.total} ${p.total === 1 ? 'vote' : 'votes'}</small>
    </div>`;
  }

  joinButton(meetingId) {
    if (!meetingId) return '';
    return this.onJoinMeeting
      ? `<button type="button" class="btn small primary" data-cv="join-meeting" data-meeting="${this.esc(meetingId)}">Join</button>`
      : `<a class="btn small primary" href="#/meet/${encodeURIComponent(meetingId)}">Join</a>`;
  }

  // ---------------------------------------------------------------- voice messages

  async startVoice() {
    if (this.voice) return;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch {
      return this.toast('Microphone blocked. Allow it in your browser’s site settings to record.');
    }
    const mimeType = VOICE_TYPES.find((t) => window.MediaRecorder.isTypeSupported?.(t));
    const rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    const chunks = [];
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    rec.start(250);
    this.voice = { rec, stream, chunks, started: Date.now(), timer: setInterval(() => {
      const node = this.el?.querySelector('.cv-rec-time');
      if (node && this.voice) node.textContent = clock(Date.now() - this.voice.started);
      // Voice messages stop at 15 minutes.
      if (this.voice && Date.now() - this.voice.started > 15 * 60_000) this.stopVoice(true);
    }, 500) };
    navigator.vibrate?.(30);
    this.render();
  }

  async stopVoice(send) {
    const voice = this.voice;
    if (!voice) return;
    this.voice = null;
    clearInterval(voice.timer);
    await new Promise((resolve) => {
      voice.rec.onstop = resolve;
      if (voice.rec.state === 'inactive') resolve();
      else voice.rec.stop();
    });
    for (const track of voice.stream.getTracks()) track.stop();
    if (!send) return this.render();
    const type = (voice.rec.mimeType || voice.chunks[0]?.type || 'audio/webm').split(';')[0];
    const blob = new Blob(voice.chunks, { type });
    if (Date.now() - voice.started < 800 || !blob.size) {
      this.toast('Tap 🎙, talk, then tap ➤ to send.');
      return this.render();
    }
    const ext = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm';
    const stamp = new Date().toISOString().slice(0, 19).replace('T', ' ').replace(/:/g, '.');
    await this.upload([new File([blob], `Voice message ${stamp}.${ext}`, { type })]);
    if (this.pending.length) await this.send('');
  }

  // Edit and delete follow the server's canEdit / canDelete: your own messages, or anything for the super admin.
  menuHtml(m, mine) {
    const id = this.esc(m.id);
    const del = m.canDelete ? `<button type="button" class="danger" data-cv="unsend" data-id="${id}">🗑 ${mine ? 'Unsend for everyone' : 'Delete for everyone'}</button>` : '';
    if (m.kind !== 'text') return `<div class="cv-menu" role="menu">${del}</div>`;
    const c = this.conversation || {};
    const pinned = (c.pins || []).some((p) => p.id === m.id);
    const canPin = c.type !== 'group' || c.canEditInfo;
    return `
      <div class="cv-menu" role="menu">
        <div class="cv-react-bar">${REACTIONS.map((e) => `<button type="button" data-cv="react" data-id="${id}" data-e="${e}" aria-label="React ${e}">${e}</button>`).join('')}</div>
        ${c.canSend === false ? '' : `<button type="button" data-cv="reply" data-id="${id}">↩ Reply</button>`}
        <button type="button" data-cv="forward" data-id="${id}">↪ Forward</button>
        ${m.body ? `<button type="button" data-cv="copy" data-id="${id}">⧉ Copy</button>` : ''}
        <button type="button" data-cv="star" data-id="${id}">${m.starred ? '☆ Unstar' : '★ Star'}</button>
        ${canPin ? `<button type="button" data-cv="pin" data-id="${id}">📌 ${pinned ? 'Unpin' : 'Pin'}</button>` : ''}
        ${m.attachments?.length ? `<button type="button" data-cv="save-drive" data-id="${id}">💾 Save to Drive</button>` : ''}
        <button type="button" data-cv="share-out" data-id="${id}">↗ Share…</button>
        ${m.canEdit ? `<button type="button" data-cv="edit" data-id="${id}">✎ Edit</button>` : ''}
        <button type="button" data-cv="hide" data-id="${id}">🙈 Delete for me</button>
        ${del}
      </div>`;
  }

  // ---------------------------------------------------------------- actions

  find(id) {
    return this.messages.find((m) => m.id === id);
  }

  replace(message) {
    const i = this.messages.findIndex((m) => m.id === message.id);
    if (i === -1) this.messages.push(message);
    else this.messages[i] = message;
  }

  async send(text) {
    const body = (text ?? this.draft).trim();
    if (text === '' && !this.pending.length) return;
    if ((!body && !this.pending.length) || this.sending || this.uploading) return;
    this.sending = true;
    try {
      if (this.editing) {
        const { message } = await this.api('PATCH', this.path(`/messages/${encodeURIComponent(this.editing.id)}`), { at: this.editing.at, body });
        this.replace(message);
      } else {
        const { message } = await this.api('POST', this.path('/messages'), {
          body,
          replyTo: this.replyTo ? { id: this.replyTo.id, at: this.replyTo.at } : undefined,
          attachments: this.pending.map(({ key, name, type, size }) => ({ key, name, type, size })),
        });
        this.replace(message);
      }
      if (text === undefined) this.draft = '';
      for (const f of this.pending) if (f.preview) URL.revokeObjectURL(f.preview);
      Object.assign(this, { pending: [], replyTo: null, editing: null, emojiOpen: false });
    } catch (error) {
      this.toast(error.message);
    }
    this.sending = false;
    this.render();
    this.focus();
    this.onUpdate(this);
  }

  focus() {
    const input = this.el?.querySelector('.cv-compose textarea');
    if (!input) return;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }

  async upload(files) {
    for (const file of files) {
      if (file.size > 25 * 1024 * 1024) {
        this.toast(`${file.name} is over 25 MB.`);
        continue;
      }
      this.uploading += 1;
      this.render();
      try {
        const type = file.type || 'application/octet-stream';
        const slot = await this.api('POST', this.path('/uploads'), { name: file.name, type, size: file.size });
        const res = await fetch(slot.url, { method: 'PUT', headers: { 'content-type': slot.type }, body: file });
        if (!res.ok) throw new Error(`Upload failed (${res.status}).`);
        this.pending.push({ key: slot.key, name: slot.name, type: slot.type, size: file.size, preview: IMAGE_RE.test(type) || VIDEO_RE.test(type) ? URL.createObjectURL(file) : null, video: VIDEO_RE.test(type) });
      } catch (error) {
        this.toast(`${file.name}: ${error.message}`);
      }
      this.uploading -= 1;
    }
    this.render();
    this.focus();
  }

  async onClick(event) {
    const target = event.target.closest('[data-cv]');
    if (!target || !this.el.contains(target)) {
      if (this.menuFor && !event.target.closest('.cv-menu')) {
        this.menuFor = null;
        this.patch();
      }
      return;
    }
    const action = target.dataset.cv;
    const m = target.dataset.id && this.find(target.dataset.id);
    if (action === 'jump') {
      event.preventDefault();
      const node = this.el.querySelector(`#cv-${CSS.escape(target.dataset.id)}`);
      node?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      node?.classList.add('flash');
      setTimeout(() => node?.classList.remove('flash'), 1200);
      return;
    }
    if (action === 'menu') {
      this.menuFor = this.menuFor === m.id ? null : m.id;
      return this.patch();
    }
    if (action === 'react') {
      this.menuFor = null;
      try {
        const { message } = await this.api('POST', this.path(`/messages/${encodeURIComponent(m.id)}/react`), { at: m.at, emoji: target.dataset.e });
        this.replace(message);
      } catch (error) {
        this.toast(error.message);
      }
      return this.patch();
    }
    if (action === 'reply' || action === 'edit') {
      this.menuFor = null;
      if (action === 'reply') Object.assign(this, { replyTo: m, editing: null });
      else Object.assign(this, { editing: m, replyTo: null, draft: m.body });
      this.render();
      return this.focus();
    }
    if (action === 'copy') {
      this.menuFor = null;
      this.patch();
      try {
        await navigator.clipboard.writeText(m.body);
        this.toast('Copied');
      } catch {}
      return;
    }
    if (action === 'unsend') {
      this.menuFor = null;
      if (!confirm(m.authorEmail === this.getMe().email ? 'Unsend this message for everyone?' : 'Delete this message for everyone?')) return this.patch();
      try {
        const { message } = await this.api('DELETE', `${this.path(`/messages/${encodeURIComponent(m.id)}`)}?at=${encodeURIComponent(m.at)}`);
        this.replace(message);
      } catch (error) {
        this.toast(error.message);
      }
      return this.patch();
    }
    if (action === 'pin-next') {
      this.pinIndex = (this.pinIndex || 0) + 1;
      const host = this.el.querySelector('.cv-pins-host');
      if (host) host.innerHTML = this.pinsHtml();
      return;
    }
    if (action === 'vote') {
      const poll = m.poll;
      const i = Number(target.dataset.i);
      const mine = poll.options.map((o, n) => (o.mine ? n : -1)).filter((n) => n >= 0);
      const options = poll.multiple ? (mine.includes(i) ? mine.filter((n) => n !== i) : [...mine, i]) : mine.includes(i) ? [] : [i];
      try {
        const { message } = await this.api('POST', this.path(`/messages/${encodeURIComponent(m.id)}/vote`), { at: m.at, options });
        this.replace(message);
      } catch (error) {
        this.toast(error.message);
      }
      return this.patch();
    }
    if (action === 'poll-new') return this.pollDialog();
    if (['forward', 'star', 'pin', 'hide', 'save-drive', 'share-out'].includes(action)) {
      this.menuFor = null;
      this.patch();
      return this.extraAction(action, m);
    }
    if (action === 'cancel-context') {
      if (this.editing) this.draft = '';
      Object.assign(this, { replyTo: null, editing: null });
      this.render();
      return this.focus();
    }
    if (action === 'unattach') {
      const [removed] = this.pending.splice(Number(target.dataset.i), 1);
      if (removed?.preview) URL.revokeObjectURL(removed.preview);
      return this.render();
    }
    if (action === 'emoji-toggle') {
      this.emojiOpen = !this.emojiOpen;
      this.render();
      return this.focus();
    }
    if (action === 'emoji') {
      const input = this.el.querySelector('.cv-compose textarea');
      const start = input.selectionStart ?? this.draft.length;
      this.draft = `${this.draft.slice(0, start)}${target.dataset.e}${this.draft.slice(input.selectionEnd ?? start)}`;
      this.render();
      const next = this.el.querySelector('.cv-compose textarea');
      next.focus();
      next.setSelectionRange(start + target.dataset.e.length, start + target.dataset.e.length);
      return;
    }
    if (action === 'quick-like') return this.send('👍');
    if (action === 'camera') {
      const file = await openCamera({ toast: this.toast });
      if (file) {
        await this.upload([file]);
        this.el?.querySelector('textarea')?.focus();
      }
      return;
    }
    if (action === 'voice-start') return this.startVoice();
    if (action === 'voice-send') return this.stopVoice(true);
    if (action === 'voice-cancel') return this.stopVoice(false);
    if (action === 'call-back') return this.onCall?.(target.dataset.video === '1');
    if (action === 'join-meeting') return this.onJoinMeeting?.(target.dataset.meeting);
  }

  // ---------------------------------------------------------------- forward, star, pin, polls, sharing

  dialog(html, onSubmit) {
    const node = document.createElement('dialog');
    node.className = 'dialog lc-dialog cv-dialog';
    node.innerHTML = `<form>${html}<p class="cv-dialog-error" role="alert" hidden></p></form>`;
    document.body.append(node);
    node.addEventListener('close', () => node.remove());
    node.addEventListener('click', (e) => {
      if (e.target.closest('[data-close]')) node.close();
    });
    const form = node.querySelector('form');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const error = node.querySelector('.cv-dialog-error');
      error.hidden = true;
      const button = form.querySelector('button.primary');
      if (button) button.disabled = true;
      try {
        if ((await onSubmit(new FormData(form), form)) !== false) node.close();
      } catch (err) {
        error.textContent = err.message;
        error.hidden = false;
      }
      if (button) button.disabled = false;
    });
    node.showModal();
    return node;
  }

  async extraAction(action, m) {
    const { esc } = this;
    const at = { at: m.at };
    try {
      if (action === 'star') {
        const { starred } = await this.api('POST', this.path(`/messages/${encodeURIComponent(m.id)}/star`), { ...at, on: !m.starred });
        this.replace({ ...m, starred });
        this.toast(starred ? 'Starred' : 'Unstarred');
        return this.patch();
      }
      if (action === 'pin') {
        const on = !(this.conversation?.pins || []).some((p) => p.id === m.id);
        const { pins } = await this.api('POST', this.path(`/messages/${encodeURIComponent(m.id)}/pin`), { ...at, on });
        this.conversation.pins = pins;
        this.pinIndex = 0;
        await this.poll();
        return this.patch();
      }
      if (action === 'hide') {
        if (!confirm('Delete this message just for you? Others still see it.')) return;
        await this.api('DELETE', `${this.path(`/messages/${encodeURIComponent(m.id)}`)}?at=${encodeURIComponent(m.at)}&forMe=1`);
        this.messages = this.messages.filter((x) => x.id !== m.id);
        return this.patch();
      }
      if (action === 'save-drive') {
        for (let i = 0; i < m.attachments.length; i += 1) await this.api('POST', '/drive/from-chat', { conv: this.id, id: m.id, at: m.at, index: i });
        return this.toast(`Saved ${m.attachments.length === 1 ? m.attachments[0].name : `${m.attachments.length} files`} to Lyr Drive`);
      }
      if (action === 'forward') {
        const { chats } = await this.api('GET', '/drive/chats');
        const list = chats.filter((c) => c.id !== this.id);
        if (!list.length) return this.toast('No other chats to forward to yet.');
        const dlg = this.dialog(`<h2>Forward to…</h2><input type="search" class="cv-filter" placeholder="Search chats" aria-label="Search chats" />
          <div class="lc-pick cv-pick">${list.map((c) => `<label class="lc-row" data-name="${esc(c.title.toLowerCase())}"><input type="checkbox" name="to" value="${esc(c.id)}" /><span class="avatar lc-av group" aria-hidden="true">${c.type === 'group' ? '👥' : c.type === 'ws' ? '🏢' : esc(String(c.title || '?')[0].toUpperCase())}</span><span class="lc-row-main"><b>${esc(c.title)}</b></span></label>`).join('')}</div>
          <p class="muted small">Up to 5 chats. Photos and files go too.</p>
          <div class="row end"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Forward</button></div>`, async (data) => {
          const to = data.getAll('to');
          if (!to.length) throw new Error('Pick a chat.');
          await this.api('POST', this.path(`/messages/${encodeURIComponent(m.id)}/forward`), { ...at, to });
          this.toast(`Forwarded to ${to.length} chat${to.length === 1 ? '' : 's'}`);
          this.onUpdate(this);
        });
        dlg?.querySelector('.cv-filter')?.addEventListener('input', (e) => {
          const q = e.target.value.trim().toLowerCase();
          for (const row of dlg.querySelectorAll('.cv-pick .lc-row')) row.hidden = q && !row.dataset.name.includes(q);
        });
        dlg?.addEventListener('change', () => {
          const boxes = [...dlg.querySelectorAll('input[name="to"]')];
          const n = boxes.filter((b) => b.checked).length;
          for (const b of boxes) b.disabled = !b.checked && n >= 5;
        });
        return;
      }
      if (action === 'share-out') {
        const text = [m.poll ? `📊 ${m.poll.question}\n${m.poll.options.map((o) => `• ${o.text}`).join('\n')}` : m.body, ...(m.attachments || []).map((a) => a.name)].filter(Boolean).join('\n');
        const { connections } = await this.api('GET', '/connections').catch(() => ({ connections: [] }));
        const out = connections.filter((c) => c.canSend);
        const dlg = this.dialog(`<h2>Share message</h2>
          <div class="cv-share-list">
            ${navigator.share ? '<button type="button" class="lc-row" data-share="device"><span class="avatar lc-av group" aria-hidden="true">📱</span><span class="lc-row-main"><b>Other apps on this device</b><small>WhatsApp, email, SMS…</small></span></button>' : ''}
            ${out.map((c) => `<button type="button" class="lc-row" data-share="${esc(c.id)}"><span class="avatar lc-av group" aria-hidden="true">${{ slack: '💬', teams: '🟪', discord: '🎮', gchat: '🟩' }[c.service] || '🔗'}</span><span class="lc-row-main"><b>${esc(c.name)}</b><small>${esc(c.serviceName)}</small></span></button>`).join('')}
          </div>
          ${out.length ? '' : '<p class="muted small">Connect Slack, Microsoft Teams, Discord or Google Chat in Lyrsoft Work → <a href="/app/#/connections" target="_blank" rel="noopener">Connections</a> to share there.</p>'}
          <div class="row end"><button type="button" class="btn" data-close>Close</button></div>`, () => {});
        dlg?.addEventListener('click', async (e) => {
          const b = e.target.closest('[data-share]');
          if (!b) return;
          b.disabled = true;
          try {
            if (b.dataset.share === 'device') await navigator.share({ text: text || 'Lyr Chat message' });
            else {
              await this.api('POST', `/connections/${encodeURIComponent(b.dataset.share)}/send`, { from: { chat: { conv: this.id, id: m.id, at: m.at } } });
              this.toast('Shared');
            }
            dlg.close();
          } catch (error) {
            if (error.name !== 'AbortError') this.toast(error.message);
            b.disabled = false;
          }
        });
      }
    } catch (error) {
      this.toast(error.message);
    }
  }

  pollDialog() {
    const dlg = this.dialog(`<h2>Create poll</h2>
      <label>Question<input name="question" maxlength="300" required placeholder="Ask a question" /></label>
      <div class="cv-poll-options">${[1, 2, 3].map((n) => `<input name="option" maxlength="100" placeholder="Option ${n}" aria-label="Option ${n}" />`).join('')}</div>
      <button type="button" class="btn small ghost" data-add-option>＋ Add option</button>
      <label class="cv-check"><input type="checkbox" name="multiple" /> Allow more than one answer</label>
      <div class="row end"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Send poll</button></div>`, async (data) => {
      const { message } = await this.api('POST', this.path('/messages'), { poll: { question: data.get('question'), options: data.getAll('option'), multiple: data.get('multiple') === 'on' } });
      this.replace(message);
      this.patch();
      this.scrollToEnd();
      this.onUpdate(this);
    });
    dlg?.querySelector('[data-add-option]')?.addEventListener('click', () => {
      const box = dlg.querySelector('.cv-poll-options');
      if (box.children.length >= 12) return;
      const input = document.createElement('input');
      Object.assign(input, { name: 'option', maxLength: 100, placeholder: `Option ${box.children.length + 1}` });
      box.append(input);
      input.focus();
    });
    setTimeout(() => dlg?.querySelector('input[name="question"]')?.focus());
  }

  onInput(event) {
    if (!event.target.matches('.cv-compose textarea')) return;
    const hadText = Boolean(this.draft.trim());
    this.draft = event.target.value;
    this.autosize();
    // Swap the 👍 button for Send (and back) without redrawing the textarea.
    if (hadText !== Boolean(this.draft.trim()) && !this.pending.length) {
      const old = this.el.querySelector('.cv-send');
      old.outerHTML = this.draft.trim()
        ? '<button class="btn primary cv-send" type="submit" aria-label="Send">➤</button>'
        : this.quickButtons();
    }
    if (this.draft.trim() && Date.now() - this.lastTypingPing > TYPING_PING_MS) {
      this.lastTypingPing = Date.now();
      this.api('POST', this.path('/typing')).catch(() => {});
    }
  }

  listen() {
    const handlers = [
      ['click', (e) => this.onClick(e)],
      ['input', (e) => this.onInput(e)],
      ['change', (e) => e.target.matches('[data-cv-file]') && this.upload([...e.target.files])],
      ['submit', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.send();
      }],
      // Enter sends, Shift+Enter adds a line; Escape cancels a reply or edit.
      ['keydown', (e) => {
        if (!e.target.matches('.cv-compose textarea')) return;
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
          e.preventDefault();
          this.send();
        } else if (e.key === 'Escape' && (this.replyTo || this.editing)) {
          e.stopPropagation();
          if (this.editing) this.draft = '';
          Object.assign(this, { replyTo: null, editing: null });
          this.render();
          this.focus();
        }
      }],
      // Paste a screenshot straight into the chat.
      ['paste', (e) => {
        const files = [...(e.clipboardData?.files || [])];
        if (files.length) {
          e.preventDefault();
          this.upload(files);
        }
      }],
    ];
    for (const [type, fn] of handlers) this.el.addEventListener(type, fn);
    this.handlers = handlers;
  }
}
