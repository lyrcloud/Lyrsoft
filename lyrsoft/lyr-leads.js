// Contact form for the Lyr sites that don't have one (Lyrpay, Lyrtrip, Lyrshop). One script tag adds a
// "Contact us" button (bottom left, clear of Lyrbot) that opens a short form; each message lands on that
// product's lead sheet in Lyrsoft Work and in its support inbox (POST /public/contact, api/work/leads.mjs):
//
//   <script src="https://lyrsoft.com/lyr-leads.js" data-product="lyrpay" defer></script>
//
// Optional: data-color="#6247ea", data-label="Contact us", data-offset="64px" or "var(--bottom-bar-h)" (lifts the
// button above a site's own bottom bar), data-left the same for a side rail. Renders in a shadow root, so the site's CSS can't
// affect it. Topics must match PRODUCTS in api/work/leads.mjs (leads.test.mjs checks).
(() => {
  if (window.__lyrLeads) return;
  window.__lyrLeads = true;
  const script = document.currentScript;
  const opt = (name, fallback) => script?.dataset?.[name] || fallback;
  const PRODUCTS = {
    lyrcloud: { name: 'Lyrcloud', topics: ['Domains & DNS', 'CDN & performance', 'Security & DDoS protection', 'Edge Functions & storage', 'Cloud clusters', 'Enterprise plan', 'Something else'] },
    lyrshop: { name: 'Lyrshop', topics: ['Shopping & orders', 'Selling on Lyrshop', 'Brand partnership', 'Wholesale', 'Something else'] },
    lyrpay: { name: 'Lyrpay', topics: ['Personal account', 'Business payments', 'Developer API', 'Cards & payouts', 'Partnership', 'Something else'] },
    lyrtrip: { name: 'Lyrtrip', topics: ['Flights', 'Hotels', 'Help with a booking', 'Travel agency or group', 'Partnership', 'Something else'] },
  };
  const product = Object.hasOwn(PRODUCTS, opt('product', '')) ? opt('product') : null;
  if (!product) return;
  const info = PRODUCTS[product];
  const color = /^#[0-9a-f]{3,8}$/i.test(opt('color', '')) ? opt('color') : '#6247ea';
  const label = opt('label', 'Contact us');
  // "var(--x)" gets a 0px fallback, so pages that only set the variable on phones still work.
  const length = (name) => {
    const value = opt(name, '');
    if (/^\d{1,3}px$/.test(value)) return value;
    const v = value.match(/^var\((--[\w-]+)\)$/);
    return v ? `var(${v[1]}, 0px)` : '0px';
  };
  const offset = length('offset');
  const left = length('left');
  const endpoint = `${script?.src ? new URL(script.src).origin : 'https://lyrsoft.com'}/public/contact`;
  const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const mailIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M4 5h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Zm0 2v.4l8 5.1 8-5.1V7H4Zm16 2.8-7.46 4.75a1 1 0 0 1-1.08 0L4 9.8V17h16V9.8Z"/></svg>';

  const host = document.createElement('div');
  host.style.cssText = `position:fixed;left:calc(18px + ${left});bottom:calc(18px + ${offset});z-index:2147482999`;
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
    <style>
      :host { all: initial; }
      * { box-sizing: border-box; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
      .open { display: inline-flex; align-items: center; gap: 8px; padding: 11px 16px; border: 0; border-radius: 999px; color: #fff;
        background: ${color}; font-size: 14px; font-weight: 650; cursor: pointer; box-shadow: 0 8px 24px rgba(15, 23, 42, .22); }
      .open svg { width: 18px; height: 18px; }
      .panel { position: absolute; left: 0; bottom: 56px; width: min(360px, calc(100vw - 36px)); max-height: calc(100vh - 100px - ${offset}); max-height: calc(100dvh - 100px - ${offset}); overflow: auto; overscroll-behavior: contain;
        padding: 18px; border-radius: 16px; color: #0f172a; background: #fff; box-shadow: 0 18px 48px rgba(15, 23, 42, .28); }
      .panel[hidden] { display: none; }
      h2 { margin: 0 0 4px; font-size: 17px; }
      p { margin: 0 0 12px; color: #475569; font-size: 13px; line-height: 1.45; }
      label { display: block; margin: 0 0 10px; color: #334155; font-size: 12px; font-weight: 600; }
      input, select, textarea { display: block; width: 100%; margin-top: 4px; padding: 9px 10px; border: 1px solid #cbd5e1; border-radius: 9px;
        color: #0f172a; background: #fff; font-size: 16px; font-weight: 400; } /* 16px: iPhone doesn't zoom in */
      input:focus, select:focus, textarea:focus { outline: 2px solid ${color}; outline-offset: 0; border-color: transparent; }
      textarea { min-height: 96px; resize: vertical; }
      .trap { position: absolute; left: -9999px; }
      .row { display: flex; gap: 8px; justify-content: flex-end; align-items: center; }
      .send { padding: 10px 16px; border: 0; border-radius: 9px; color: #fff; background: ${color}; font-size: 14px; font-weight: 650; cursor: pointer; }
      .send[disabled] { opacity: .6; cursor: wait; }
      .close { position: absolute; top: 10px; right: 10px; width: 30px; height: 30px; border: 0; border-radius: 50%; color: #64748b; background: transparent; font-size: 20px; cursor: pointer; }
      .error { color: #b91c1c; }
      .done { padding: 8px 0; }
    </style>
    <div class="panel" role="dialog" aria-label="Contact ${esc(info.name)}" hidden>
      <button class="close" type="button" aria-label="Close">×</button>
      <div class="body"></div>
    </div>
    <button class="open" type="button" aria-haspopup="dialog">${mailIcon}<span>${esc(label)}</span></button>`;

  const panel = root.querySelector('.panel');
  const body = root.querySelector('.body');
  const formHtml = () => `
    <h2>Contact ${esc(info.name)}</h2>
    <p>Send us a message and the team replies by email, usually within a day.</p>
    <form novalidate>
      <label>Name<input name="name" autocomplete="name" maxlength="100" required></label>
      <label>Email<input name="email" type="email" autocomplete="email" maxlength="254" required></label>
      <label>Company <span style="font-weight:400;color:#64748b">(optional)</span><input name="company" autocomplete="organization" maxlength="120"></label>
      <label>Topic<select name="service"><option value="">Choose one</option>${info.topics.map((t) => `<option>${esc(t)}</option>`).join('')}</select></label>
      <label>Message<textarea name="message" maxlength="5000" required></textarea></label>
      <input class="trap" name="website" tabindex="-1" autocomplete="off" aria-hidden="true">
      <p class="error" role="alert" hidden></p>
      <div class="row"><button class="send" type="submit">Send message</button></div>
    </form>`;
  const showForm = () => {
    body.innerHTML = formHtml();
    root.querySelector('form').addEventListener('submit', submit);
  };

  async function submit(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const error = form.querySelector('.error');
    const send = form.querySelector('.send');
    const data = Object.fromEntries(new FormData(form));
    error.hidden = true;
    send.disabled = true;
    send.textContent = 'Sending…';
    try {
      const res = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...data, product }) });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(out.error || out.message || 'Something went wrong. Please try again.');
      body.innerHTML = `<h2>Thanks, ${esc(data.name.split(' ')[0] || 'there')}!</h2><p class="done">Your message is with the ${esc(info.name)} team. We'll reply to ${esc(data.email)}.</p><div class="row"><button class="send" type="button">Close</button></div>`;
      body.querySelector('.send').addEventListener('click', () => { panel.hidden = true; showForm(); });
    } catch (err) {
      error.textContent = err.message === 'Failed to fetch' ? 'Can’t reach us right now. Check your connection and try again.' : err.message;
      error.hidden = false;
      send.disabled = false;
      send.textContent = 'Send message';
    }
  }

  root.querySelector('.open').addEventListener('click', () => {
    panel.hidden = !panel.hidden;
    if (!panel.hidden) root.querySelector('input[name="name"]')?.focus();
  });
  root.querySelector('.close').addEventListener('click', () => { panel.hidden = true; });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') panel.hidden = true; });
  showForm();
  const mount = () => document.body.appendChild(host);
  if (document.body) mount();
  else document.addEventListener('DOMContentLoaded', mount);
})();
