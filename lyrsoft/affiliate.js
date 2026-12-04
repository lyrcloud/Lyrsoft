// #/affiliate: Lyr affiliates & partners, one program for Lyrcloud and Lyrsoft. Plugged into app.js like
// account.js. The program itself lives in Lyrcloud's account API (api/account/affiliates.mjs there, table
// lyr-affiliates), which this app already signs in to; staff review partners and pay payouts in the
// Lyrcloud admin console (www.lyrcloud.com/dash/#/admin?tab=affiliates).
import { authFetch } from './auth.js';

const cents = (n) => `${n < 0 ? '−' : ''}$${(Math.abs(n || 0) / 100).toFixed(2)}`;
const pct = (n) => `${Number(n || 0).toLocaleString(undefined, { maximumFractionDigits: 1 })}%`;
const day = (iso) => new Date(iso).toLocaleDateString();

let countries;
function countryOptions(selected) {
  if (!countries) {
    const names = new Intl.DisplayNames(undefined, { type: 'region' });
    const codes = [];
    for (let a = 65; a <= 90; a += 1) {
      for (let b = 65; b <= 90; b += 1) {
        const code = String.fromCharCode(a, b);
        const name = names.of(code);
        if (name && name !== code && !/Unknown/i.test(name)) codes.push([code, name]);
      }
    }
    countries = codes.filter(([code]) => !['EU', 'EZ', 'UN', 'QO', 'XA', 'XB', 'ZZ'].includes(code)).sort((x, y) => x[1].localeCompare(y[1]));
  }
  return countries.map(([code, name]) => `<option value="${code}"${code === selected ? ' selected' : ''}>${name}</option>`).join('');
}

export function createAffiliate({ esc, toast, render }) {
  const state = { data: null, error: '', loading: false, editing: null };

  async function call(path, { method = 'GET', body } = {}) {
    const res = await authFetch(path, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || data.message || `The affiliate service answered ${res.status}`);
    return data;
  }

  async function load(route) {
    if (route.view !== 'affiliate' || state.data || state.loading) return;
    state.loading = true;
    try {
      state.data = await call('/affiliate');
      state.error = '';
    } catch (error) {
      state.error = error.message;
    }
    state.loading = false;
  }
  const ready = (route) => route.view !== 'affiliate' || Boolean(state.data || state.error);

  async function save(button, path, options, message) {
    if (button) button.disabled = true;
    try {
      await call(path, options);
      state.data = await call('/affiliate');
      state.editing = null;
      if (message) toast(message);
      render();
    } catch (error) {
      toast(error.message);
    }
    if (button?.isConnected) button.disabled = false;
  }

  function sidebarLink(route) {
    return `<a href="#/affiliate"${route.view === 'affiliate' ? ' aria-current="page"' : ''}><span class="nav-icon" aria-hidden="true">🤝</span>Affiliates &amp; partners</a>`;
  }

  function commissionStatus(c) {
    if (c.status === 'pending' && c.payoutId) return '<span class="aff-badge wait">In payout</span>';
    if (c.status === 'pending' && c.commissionCents > 0 && Date.parse(c.availableAt) > Date.now()) return `<span class="aff-badge wait">Held to ${esc(day(c.availableAt))}</span>`;
    if (c.status === 'pending') return '<span class="aff-badge ok">Available</span>';
    if (c.status === 'paid') return '<span class="aff-badge ok">Paid</span>';
    if (c.status === 'reversed') return '<span class="aff-badge bad">Reversed</span>';
    return esc(c.status);
  }
  const PARTNER_STATUS = { pending: '<span class="aff-badge wait">In review</span>', approved: '<span class="aff-badge ok">Approved</span>', rejected: '<span class="aff-badge bad">Not approved</span>', suspended: '<span class="aff-badge bad">Suspended</span>' };

  function view() {
    const head = '<header class="page-head"><div><h1>Affiliates &amp; partners</h1><p>Earn from every customer you bring to Lyrsoft and Lyrcloud. One program, one link, one Lyr account.</p></div></header>';
    if (state.error) return `${head}<section class="panel"><p class="error-text">${esc(state.error)}</p><button class="btn" data-click="aff-retry">Try again</button></section>`;
    const d = state.data;
    const b = d.balances;
    const stat = (label, value, note = '') => `<div class="panel stat"><span>${label}</span><b>${value}</b>${note ? `<small class="muted small">${note}</small>` : ''}</div>`;
    const linkRow = (label, url) => `<li><span class="muted small">${label}</span><code>${esc(url)}</code><button class="btn small" data-click="aff-copy" data-value="${esc(url)}">Copy</button></li>`;
    const rates = Object.entries(d.sources).map(([id, label]) => `<li><b>${pct(d.myRates[id])}</b> of ${id === 'lyrcloud-domain' ? 'Lyrcloud’s margin on each <b>domain</b> order' : `every <b>${esc(label)}</b> payment`}</li>`).join('');
    const available = Math.max(0, b.availableCents);
    const canPay = d.payoutMethod && available >= d.minPayoutCents && !d.payouts.some((p) => p.status === 'requested') && d.status !== 'suspended';
    const pm = d.payoutMethod;
    const partner = d.partner;
    const editingApp = state.editing === 'partner' || !partner;
    const appForm = `
      <form class="stack" data-form="aff-partner">
        <div class="form-grid">
          <label>Company or your name<input name="company" required maxlength="100" value="${esc(partner?.company || '')}" /></label>
          <label>Website or profile<input name="website" required maxlength="200" placeholder="https://" value="${esc(partner?.website || '')}" /></label>
          <label>Country<select name="country" required><option value="">Choose…</option>${countryOptions(partner?.country || '')}</select></label>
          <label>Kind of partner<select name="type" required>${Object.entries(d.partnerTypes).map(([id, label]) => `<option value="${id}"${partner?.type === id ? ' selected' : ''}>${esc(label)}</option>`).join('')}</select></label>
        </div>
        <label>Who are your customers or audience?<input name="audience" maxlength="200" placeholder="e.g. 2,000 newsletter readers, 40 agency clients a year" value="${esc(partner?.audience || '')}" /></label>
        <label>How will you work with Lyr?<textarea name="about" rows="4" required minlength="20" maxlength="800">${esc(partner?.about || '')}</textarea></label>
        <div class="row">${partner ? '<button class="btn" type="button" data-click="aff-edit" data-value="">Cancel</button>' : ''}<button class="btn primary">${partner ? 'Save' : 'Apply to be a partner'}</button></div>
      </form>`;
    return `
      ${head}
      ${d.enabled ? '' : '<p class="error-text">The program is paused: new referrals and commissions aren’t counted for now.</p>'}
      ${d.status === 'suspended' ? '<p class="error-text">Your affiliate account is on hold. Contact support@lyrcloud.com.</p>' : ''}
      <div class="stat-row">
        ${stat('Available', cents(available), available >= d.minPayoutCents ? 'Ready to pay out' : `Payouts from ${cents(d.minPayoutCents)}`)}
        ${stat('Held', cents(b.pendingCents), `${d.holdDays}-day refund window`)}
        ${stat('Paid to you', cents(b.paidCents), b.requestedCents ? `${cents(b.requestedCents)} on its way` : '')}
        ${stat('Referred accounts', d.referrals.count, `${d.referrals.customers} paying`)}
      </div>
      <div class="fin-grid two">
        <section class="panel">
          <h2 class="mkt-h2">Your links</h2>
          <ul class="aff-links">
            ${linkRow('Lyrsoft', d.links.lyrsoft)}
            ${linkRow('Lyrcloud', d.links.lyrcloud)}
          </ul>
          <p class="muted small">Add <code>?ref=${esc(d.code)}</code> to any lyrsoft.com or lyrcloud.com page. New Lyr accounts made within ${d.attributionDays} days of the click are yours, and you earn on what they pay for ${d.recurringMonths} months.</p>
          <form class="row" data-form="aff-code">
            <label style="flex:1">Your code<input name="code" value="${esc(d.code)}" minlength="4" maxlength="20" pattern="[A-Za-z0-9-]{4,20}" /></label>
            <button class="btn">Change</button>
          </form>
        </section>
        <section class="panel">
          <h2 class="mkt-h2">What you earn ${partner?.status === 'approved' ? `<span class="aff-badge ok">${esc(d.tiers[partner.tier] || 'Partner')}</span>` : ''}</h2>
          <ul class="plan-features">${rates}</ul>
          <p class="muted small">Commissions are held ${d.holdDays} days in case of a refund. A refund takes the commission back; if it was paid already, it comes off your next payout.</p>
        </section>
      </div>
      <section class="panel">
        <div class="row spread"><h2 class="mkt-h2">Payouts</h2>${canPay ? `<button class="btn primary" data-click="aff-payout">Pay me ${cents(available)}</button>` : ''}</div>
        ${pm && state.editing !== 'payout'
          ? `<p>Paid by <b>${esc(d.payoutMethods[pm.method])}</b>${pm.details ? ` · <code>${esc(pm.details.length > 60 ? `${pm.details.slice(0, 60)}…` : pm.details)}</code>` : ''} <button class="btn small" data-click="aff-edit" data-value="payout">Change</button></p>`
          : `<form class="stack" data-form="aff-payout-method">
              <div class="form-grid">
                <label>Pay me by<select name="method">${Object.entries(d.payoutMethods).map(([id, label]) => `<option value="${id}"${pm?.method === id ? ' selected' : ''}>${esc(label)}</option>`).join('')}</select></label>
                <label>Details<input name="details" maxlength="500" value="${esc(pm?.details || '')}" placeholder="Lyrpay or PayPal email; for a bank: holder, bank, account, SWIFT" /></label>
              </div>
              <div class="row">${pm ? '<button class="btn" type="button" data-click="aff-edit" data-value="">Cancel</button>' : ''}<button class="btn primary">Save</button></div>
            </form>`}
        ${d.payouts.length ? `<div class="table-scroll"><table class="data-table"><thead><tr><th>Asked</th><th>Amount</th><th>Method</th><th>Status</th></tr></thead><tbody>
          ${d.payouts.map((p) => `<tr><td class="small">${esc(day(p.requestedAt))}</td><td>${cents(p.amountCents)}</td><td>${esc(d.payoutMethods[p.method?.method] || '—')}</td><td>${p.status === 'paid' ? `<span class="aff-badge ok">Paid${p.decidedAt ? ` ${esc(day(p.decidedAt))}` : ''}</span>${p.reference ? ` <span class="muted small">${esc(p.reference)}</span>` : ''}` : p.status === 'requested' ? '<span class="aff-badge wait">Requested</span>' : `<span class="aff-badge bad">Not sent</span>${p.reference ? ` <span class="muted small">${esc(p.reference)}</span>` : ''}`}</td></tr>`).join('')}
        </tbody></table></div>` : '<p class="muted">No payouts yet.</p>'}
      </section>
      <section class="panel">
        <h2 class="mkt-h2">Commissions</h2>
        ${d.commissions.length ? `<div class="table-scroll"><table class="data-table"><thead><tr><th>Date</th><th>Order</th><th>Sale</th><th>Rate</th><th>Commission</th><th>Status</th></tr></thead><tbody>
          ${d.commissions.map((c) => `<tr><td class="small">${esc(day(c.createdAt))}</td><td>${esc(c.description || d.sources[c.source] || c.source)}</td><td>${c.saleCents ? cents(c.saleCents) : '—'}</td><td>${pct(c.rate)}</td><td>${cents(c.commissionCents)}</td><td>${commissionStatus(c)}</td></tr>`).join('')}
        </tbody></table></div>` : '<p class="muted">Nothing yet. Share your link: when someone you referred pays for a plan or a domain, it shows here.</p>'}
        ${d.referrals.recent.length ? `<h3>Recent sign-ups</h3><ul class="aff-recent">${d.referrals.recent.map((r) => `<li><b>${esc(r.who)}</b> <span class="muted small">${esc(day(r.at))}${r.site ? ` · from ${r.site === 'lyrsoft' ? 'Lyrsoft' : 'Lyrcloud'}` : ''}</span></li>`).join('')}</ul>` : ''}
      </section>
      <section class="panel">
        <h2 class="mkt-h2">Partner program ${partner ? PARTNER_STATUS[partner.status] || '' : ''}</h2>
        <p class="muted">Agencies, resellers and technology partners who bring steady business get a partner tier: ${Object.entries(d.tiers).map(([id, name]) => `${esc(name)} +${pct(d.tierBonus[id])}`).join(' · ')} on every commission, a partner badge, and a direct line to the Lyr team.</p>
        ${partner && !editingApp
          ? `<dl class="facts"><dt>Company</dt><dd>${esc(partner.company)}</dd><dt>Website</dt><dd><a href="${esc(partner.website)}" target="_blank" rel="noopener">${esc(partner.website)}</a></dd><dt>Kind</dt><dd>${esc(d.partnerTypes[partner.type] || partner.type)}</dd>${partner.status === 'approved' ? `<dt>Tier</dt><dd>${esc(d.tiers[partner.tier])}</dd>` : ''}<dt>Applied</dt><dd>${esc(day(partner.appliedAt))}</dd></dl>
             ${partner.status === 'pending' ? '<p class="muted">Thanks for applying. The Lyr team reviews applications within a few business days and emails you.</p>' : ''}
             <button class="btn" data-click="aff-edit" data-value="partner">${partner.status === 'rejected' ? 'Apply again' : 'Edit details'}</button>`
          : appForm}
      </section>
      <p class="muted small">See the full terms on <a href="https://www.lyrcloud.com/partners/" target="_blank" rel="noopener">lyrcloud.com/partners</a>.</p>`;
  }

  const clickActions = {
    'aff-retry': () => {
      state.error = '';
      state.data = null;
      load({ view: 'affiliate' }).then(render);
    },
    'aff-edit': (target) => {
      state.editing = target.dataset.value || null;
      render();
    },
    'aff-copy': async (target) => {
      try {
        await navigator.clipboard.writeText(target.dataset.value);
        toast('Link copied');
      } catch {
        toast('Couldn’t copy: select the link and copy it yourself.');
      }
    },
    'aff-payout': (target) => save(target, '/affiliate/payouts', { method: 'POST' }, 'Payout requested. We’ll email you when it’s sent.'),
  };

  const formActions = {
    'aff-code': (form, data) => save(form.querySelector('button'), '/affiliate/code', { method: 'PUT', body: { code: data.get('code') } }, 'Code changed. Your old links still work.'),
    'aff-payout-method': (form, data) => save(form.querySelector('.primary'), '/affiliate/payout-method', { method: 'PUT', body: { method: data.get('method'), details: data.get('details') } }, 'Payout details saved'),
    'aff-partner': (form, data) => save(form.querySelector('.primary'), '/affiliate/partner', { method: 'POST', body: Object.fromEntries(data) }, 'Application saved'),
  };

  return { load, ready, view, sidebarLink, clickActions, formActions };
}
