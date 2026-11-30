// The lyrsoft.com company website: mobile menu, Google sign-in, plans (plans.js, the list the API charges from),
// the contact form and the footer newsletter. Both forms go to Lyrsoft Marketing forms in the Lyrcloud workspace
// (lyrsoft.com/app/#/w/rTdTaUcI9YJo/marketing/forms); the contact form also files the enquiry on the Website leads
// board and in the support@lyrsoft.com inbox (POST /public/contact).
import { isLoggedIn, redirectToLogin } from './auth.js';
import './referral.js';
import { WORK_API_BASE } from './config.js';
import { showAndroidAppBar } from './android-app.js';
import { formatUsd, PLANS, priceCents } from './plans.js';

const MARKETING_WS = 'rTdTaUcI9YJo';
const FORMS = { contact: 'Uc_EvP-cgMmg', newsletter: 'GtckSWTca5IL' };

async function sendToForm(formId, data) {
  const response = await fetch(`${WORK_API_BASE}/public/subscribe?w=${MARKETING_WS}&f=${encodeURIComponent(formId)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ ...data, page: location.href }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.message || body.error || 'Couldn’t send. Please try again.');
  return body;
}

// Plans: monthly / yearly toggle; paid plans are picked and paid for with Lyrpay in the app.
const planCards = document.getElementById('plan-cards');
function drawPlans(period) {
  planCards.innerHTML = PLANS.map((plan) => {
    const cents = priceCents(plan.id, period);
    const price = plan.monthly === null ? 'Custom' : plan.monthly === 0 ? '$0' : formatUsd(cents);
    const per = plan.monthly ? (period === 'year' ? ' / year' : ' / month') : plan.monthly === 0 ? ' forever' : '';
    const cta = plan.monthly === null
      ? '<a class="btn btn-outline" href="#contact" data-plan="Enterprise">Talk to us</a>'
      : plan.monthly === 0
        ? '<a class="btn btn-outline" href="/app/" data-sign-in>Start free</a>'
        : `<a class="btn btn-primary" href="/app/#/billing" data-sign-in data-next="/app/#/billing">Choose ${plan.name}</a><p class="lyrpay">Pay with Lyrpay</p>`;
    return `<article class="card plan${plan.popular ? ' popular' : ''}">${plan.popular ? '<span class="flag">Most popular</span>' : ''}
      <h3>${plan.name}</h3><p class="muted small">${plan.tagline}</p>
      <p class="price">${price}<small>${per}</small></p>
      <ul>${plan.features.map((f) => `<li>${f}</li>`).join('')}</ul>${cta}</article>`;
  }).join('');
}
if (planCards) {
  drawPlans('month');
  document.querySelectorAll('.toggle [data-period]').forEach((button) =>
    button.addEventListener('click', () => {
      document.querySelectorAll('.toggle [data-period]').forEach((b) => b.setAttribute('aria-pressed', String(b === button)));
      drawPlans(button.dataset.period);
    }),
  );
}

// Lyrsoft Work used to live at the root; send old links like /#/w/... to the app.
if (location.hash.startsWith('#/')) location.replace(`/app/${location.hash}`);

document.getElementById('year').textContent = new Date().getFullYear();
showAndroidAppBar();

const toggle = document.querySelector('.nav-toggle');
const links = document.querySelector('.nav-links');
toggle.addEventListener('click', () => {
  const open = links.classList.toggle('open');
  toggle.setAttribute('aria-expanded', String(open));
});
links.addEventListener('click', (event) => {
  if (event.target.tagName === 'A') links.classList.remove('open');
});

// "Sign in" goes straight to Google (the app's own welcome page is skipped); already signed in, it opens the app.
document.addEventListener('click', (event) => {
  const link = event.target.closest('[data-sign-in]');
  if (link && !(isLoggedIn() || event.metaKey || event.ctrlKey || event.shiftKey)) {
    event.preventDefault();
    const href = link.getAttribute('href') || '';
    redirectToLogin(link.dataset.next || (href.startsWith('/app/') ? href : '/app/'), 'google');
  }
  const plan = event.target.closest('[data-plan]');
  if (plan) {
    const service = document.querySelector('#contact-form [name="service"]');
    if (service) service.value = 'Lyrsoft plan / SaaS';
  }
});

const form = document.getElementById('contact-form');
const status = form.querySelector('.form-status');
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!form.reportValidity()) return;
  const button = form.querySelector('button');
  button.disabled = true;
  status.className = 'form-status';
  status.textContent = 'Sending…';
  const data = Object.fromEntries(new FormData(form));
  try {
    // The Marketing contact form keeps every message; /public/contact also puts it on the leads board and in Mail.
    const [toForm, toLeads] = await Promise.allSettled([
      sendToForm(FORMS.contact, data),
      fetch(`${WORK_API_BASE}/public/contact`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) })
        .then(async (response) => { if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'Couldn’t send your message.'); }),
    ]);
    if (toForm.status === 'rejected' && toLeads.status === 'rejected') throw toForm.reason;
    form.reset();
    status.classList.add('ok');
    status.textContent = 'Thanks! Your message reached the Lyrsoft team. We’ll reply within one business day.';
  } catch (error) {
    status.classList.add('err');
    status.textContent = error instanceof TypeError ? 'Can’t reach Lyrsoft. Check your connection and try again.' : error.message;
  } finally {
    button.disabled = false;
  }
});

const news = document.getElementById('news-form');
const newsStatus = document.getElementById('news-status');
news?.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!news.reportValidity()) return;
  const button = news.querySelector('button');
  button.disabled = true;
  newsStatus.className = 'form-status small';
  try {
    const result = await sendToForm(FORMS.newsletter, Object.fromEntries(new FormData(news)));
    news.reset();
    newsStatus.classList.add('ok');
    newsStatus.textContent = result.message || 'Thanks! You’re subscribed.';
  } catch (error) {
    newsStatus.classList.add('err');
    newsStatus.textContent = error instanceof TypeError ? 'Can’t reach Lyrsoft. Try again.' : error.message;
  } finally {
    button.disabled = false;
  }
});

// Partners and portfolio (managed in the app's admin console, GET /public/showcase); hidden until there are entries.
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const safeUrl = (value) => (/^https:\/\//i.test(value || '') ? escapeHtml(value) : '');
async function drawShowcase() {
  const section = document.getElementById('showcase');
  if (!section) return;
  try {
    const response = await fetch(`${WORK_API_BASE}/public/showcase`);
    if (!response.ok) return;
    const { partners = [], portfolio = [] } = await response.json();
    if (partners.length) {
      document.getElementById('partners').innerHTML = partners.map((p) => {
        const inner = p.imageUrl ? `<img src="${safeUrl(p.imageUrl)}" alt="${escapeHtml(p.title)}" loading="lazy" />` : `<b>${escapeHtml(p.title)}</b>`;
        return safeUrl(p.url) ? `<a class="partner" href="${safeUrl(p.url)}" target="_blank" rel="noopener" title="${escapeHtml(p.description || p.title)}">${inner}</a>` : `<span class="partner">${inner}</span>`;
      }).join('');
      document.getElementById('partners-block').hidden = false;
    }
    if (portfolio.length) {
      document.getElementById('portfolio').innerHTML = portfolio.map((w) => `
        <${safeUrl(w.url) ? `a href="${safeUrl(w.url)}" target="_blank" rel="noopener"` : 'div'} class="card work">
          ${w.imageUrl ? `<img class="work-img" src="${safeUrl(w.imageUrl)}" alt="" loading="lazy" />` : ''}
          <h3>${escapeHtml(w.title)}</h3>
          <p>${escapeHtml(w.description)}</p>
          <p class="work-meta">${w.builtBy === 'lyrsoft' ? 'Built by Lyrsoft' : 'Built by our client'}${w.client ? ` · ${escapeHtml(w.client)}` : ''}${(w.platforms || []).length ? ` · on ${w.platforms.map(escapeHtml).join(', ')}` : ''}</p>
        </${safeUrl(w.url) ? 'a' : 'div'}>`).join('');
      document.getElementById('portfolio-block').hidden = false;
    }
    if (partners.length || portfolio.length) section.hidden = false;
  } catch {
    // The showcase is extra; the page works without it.
  }
}
drawShowcase();
