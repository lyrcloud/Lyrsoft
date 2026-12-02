// Lyrbot inside Lyr Chat (#/lyrbot): an AI help chat pinned at the top of Chats. It looks like any other
// conversation but is answered by the work API's POST /public/lyrbot in its Lyr Chat mode (topic "lyrchat"),
// Gemini first and Claude when Gemini is busy. The chat lasts for the browser tab and never reaches the
// person's real conversations.
import { WORK_API_BASE } from './config.js';

const STORAGE_KEY = 'lyrchat.lyrbot';
const WHATSAPP_URL = 'https://wa.me/16615809465';
const GREETING = "Hi, I'm Lyrbot, your AI helper for Lyr Chat. Ask me how to do anything here: chats, groups, calls, notifications, the Android app and more.";
const QUICK_QUESTIONS = ['How do I start a chat?', 'How do I turn on notifications?', 'How do I make a group?', 'What are message requests?', 'How do I get the Android app?'];

export const LYRBOT_ROBOT = `<svg viewBox="0 0 32 32" aria-hidden="true" focusable="false">
  <line x1="16" y1="3" x2="16" y2="7" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
  <circle cx="16" cy="3" r="1.8" fill="currentColor" />
  <rect x="6" y="8" width="20" height="16" rx="5" fill="currentColor" />
  <rect x="2.5" y="13" width="3" height="6" rx="1.5" fill="currentColor" />
  <rect x="26.5" y="13" width="3" height="6" rx="1.5" fill="currentColor" />
  <circle cx="12" cy="15.5" r="2.2" fill="var(--surface, #fff)" />
  <circle cx="20" cy="15.5" r="2.2" fill="var(--surface, #fff)" />
  <rect x="11" y="25" width="10" height="4" rx="2" fill="currentColor" />
</svg>`;

export const lyrbotAvatar = (extra = '') => `<span class="avatar lc-av lc-bot-av${extra}" aria-hidden="true">${LYRBOT_ROBOT}</span>`;

const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

// Escape the reply, then turn links, lyrsoft.com paths, emails and the WhatsApp number into links.
function formatReply(text) {
  return esc(text)
    .replace(/\b(https?:\/\/[^\s<]+[^\s<.,;:!?)])/g, '<a href="$1" target="_blank" rel="noopener">$1</a>')
    .replace(/(^|[\s(])(lyrsoft\.com\/[\w./?=&#-]*[\w/])/g, '$1<a href="https://$2" target="_blank" rel="noopener">$2</a>')
    .replace(/\b([\w.+-]+@[\w-]+\.[\w.-]*\w)\b/g, '<a href="mailto:$1">$1</a>')
    .replace(/(\+1[\s-]?661[\s-]?580[\s-]?9465)/g, `<a href="${WHATSAPP_URL}" target="_blank" rel="noopener">$1</a>`)
    .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
    .replace(/\n/g, '<br />');
}

function readHistory() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || '[]');
    return Array.isArray(saved) ? saved.filter((m) => m && ['user', 'assistant'].includes(m.role) && typeof m.content === 'string') : [];
  } catch {
    return [];
  }
}

function saveHistory(history) {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(history.slice(-30)));
  } catch {
    // Private browsing can block storage; the chat still works until the page closes.
  }
}

// The last thing said, for the pinned row in Chats.
export function lyrbotSnippet() {
  const last = readHistory().at(-1);
  return last ? `${last.role === 'user' ? 'You: ' : ''}${last.content.replace(/\s+/g, ' ').slice(0, 80)}` : 'AI help · ask how to use Lyr Chat';
}

// Fills `host` (the main pane) with the Lyrbot chat. `backIcon` and `onChange` come from lyrchat.js.
export function mountLyrbot(host, { backIcon, onChange = () => {} }) {
  let history = readHistory();
  let busy = false;
  let error = '';

  host.innerHTML = `
    <header class="lc-conv-head">
      <a class="lc-icon lc-back" href="#/" aria-label="Back">${backIcon}</a>${lyrbotAvatar()}
      <div class="lc-conv-title"><b>Lyrbot</b><small>AI helper · not a person</small></div>
      <div class="lc-head-actions"><button type="button" class="btn small ghost" data-bot="clear" title="Start over">New chat</button></div>
    </header>
    <div class="lc-conv-host"><div class="cv lc-bot">
      <div class="cv-messages" aria-live="polite"></div>
      <div class="lc-bot-quick" aria-label="Suggested questions"></div>
      <form class="cv-compose" novalidate>
        <div class="cv-compose-row">
          <textarea rows="1" maxlength="1000" placeholder="Ask Lyrbot…" aria-label="Your question for Lyrbot"></textarea>
          <button class="btn primary cv-send" type="submit" aria-label="Send">➤</button>
        </div>
        <p class="lc-bot-note">Lyrbot is an AI and can make mistakes. Don’t share passwords or card numbers. Need a person? <a href="#/new?to=support&amp;site=lyrchat">Chat with the official Lyr Chat account</a></p>
      </form>
    </div></div>`;

  const list = host.querySelector('.cv-messages');
  const quick = host.querySelector('.lc-bot-quick');
  const form = host.querySelector('form');
  const input = form.querySelector('textarea');
  const send = form.querySelector('.cv-send');

  const bubble = (role, html, extra = '') => `<div class="chat-msg${role === 'user' ? ' mine' : ''}">
      ${role === 'user' ? '' : `<span class="avatar small lc-bot-av" aria-hidden="true">${LYRBOT_ROBOT}</span>`}
      <div class="cv-bubble-wrap"><div class="cv-line"><div class="chat-bubble${extra}">${html}</div></div></div>
    </div>`;

  function render() {
    list.innerHTML = [
      bubble('bot', formatReply(GREETING)),
      ...history.map((m) => bubble(m.role, m.role === 'user' ? esc(m.content).replace(/\n/g, '<br />') : `<p>${formatReply(m.content)}</p>`)),
      busy ? bubble('bot', '<span class="dots" aria-label="Lyrbot is typing"><i></i><i></i><i></i></span>', ' lc-bot-typing') : '',
      error ? bubble('bot', formatReply(error), ' lc-bot-error') : '',
    ].join('');
    quick.hidden = history.length > 0 || busy;
    quick.innerHTML = QUICK_QUESTIONS.map((q) => `<button type="button" class="btn small" data-q="${esc(q)}">${esc(q)}</button>`).join('');
    send.disabled = busy;
    list.scrollTop = list.scrollHeight;
  }

  async function ask(question) {
    const text = question.trim();
    if (!text || busy) return;
    busy = true;
    error = '';
    history.push({ role: 'user', content: text });
    saveHistory(history);
    render();
    try {
      const res = await fetch(`${WORK_API_BASE}/public/lyrbot`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topic: 'lyrchat', messages: history }),
      });
      const data = (res.headers.get('Content-Type') || '').includes('application/json') ? await res.json() : {};
      if (!res.ok || !data.reply) throw new Error(data.error || '');
      history.push({ role: 'assistant', content: data.reply });
    } catch (err) {
      // Put the question back in the box so a retry doesn't send it twice.
      history.pop();
      input.value = text;
      error = err.message || 'I couldn’t connect just now. Check your connection and try again, or chat with Lyrsoft Support.';
    } finally {
      busy = false;
      saveHistory(history);
      render();
      onChange();
      input.focus();
    }
  }

  const autosize = () => {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
  };
  const submit = () => {
    const text = input.value;
    input.value = '';
    autosize();
    ask(text);
  };

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    submit();
  });
  input.addEventListener('input', autosize);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && window.matchMedia('(min-width: 820px)').matches) {
      event.preventDefault();
      submit();
    }
  });
  quick.addEventListener('click', (event) => {
    const button = event.target.closest('[data-q]');
    if (button) ask(button.dataset.q);
  });
  host.querySelector('[data-bot="clear"]').addEventListener('click', () => {
    if (busy) return;
    history = [];
    error = '';
    saveHistory(history);
    render();
    onChange();
    input.focus();
  });

  render();
  return { focus: () => input.focus() };
}
