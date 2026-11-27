// Plan & billing (#/w/<ws>/billing): the workspace's Lyrsoft plan and paying for one with Lyrpay.
// Plans and prices come from plans.js, the same list the API charges from (api/work/billing.mjs).
// Paying opens lyrpay.com; Lyrpay sends people back here with ?order=<id>, and the page asks the API to check it.
import { formatUsd, PERIODS, planById, PLANS, priceCents } from './plans.js';

export function createBilling({ api, esc, toast, render, formatDateTime }) {
  const b = { ws: null, data: null, period: 'month', checked: new Set() };
  const path = (p = '') => `/workspaces/${encodeURIComponent(b.ws)}/billing${p}`;

  async function load(route) {
    if (route.view !== 'billing') return;
    if (b.ws !== route.ws || !b.data) {
      b.ws = route.ws;
      b.data = await api('GET', path());
    }
    // Back from lyrpay.com: check the order once.
    const order = route.params.get('order');
    if (order && !b.checked.has(order)) {
      b.checked.add(order);
      try {
        const result = await api('POST', path(`/orders/${encodeURIComponent(order)}/check`));
        b.data = await api('GET', path());
        if (result.order.status === 'paid') toast(`Thanks! ${planById(result.plan.plan)?.name || 'Your plan'} is active.`);
        else if (result.order.status === 'pending') toast('Payment not finished yet. If you paid, it shows up here in a minute.');
        else toast('That payment didn’t go through. You can try again.');
      } catch (error) {
        toast(error.message);
      }
      history.replaceState(null, '', `#/w/${encodeURIComponent(b.ws)}/billing`);
    }
  }

  const ready = (route) => route.view !== 'billing' || Boolean(b.data && b.ws === route.ws);

  function view() {
    const d = b.data;
    const current = planById(d.plan.plan);
    const cards = PLANS.map((plan) => {
      const cents = priceCents(plan.id, b.period);
      const isCurrent = d.plan.plan === plan.id;
      const action = plan.monthly === null
        ? '<a class="btn" href="/#contact">Talk to us</a>'
        : plan.monthly === 0
          ? `<button class="btn" disabled>${isCurrent ? 'Current plan' : 'Included'}</button>`
          : !d.canManage
            ? '<button class="btn" disabled>Owners and admins pay</button>'
            : !d.lyrpayReady
              ? '<a class="btn" href="/#contact">Contact us to subscribe</a>'
              : `<button class="btn primary" data-click="billing-pay" data-plan="${plan.id}">${isCurrent ? 'Renew' : 'Choose'} · Pay with Lyrpay</button>`;
      return `
        <article class="plan-card${plan.popular ? ' popular' : ''}${isCurrent ? ' current' : ''}">
          ${plan.popular ? '<span class="plan-flag">Most popular</span>' : ''}
          <h2>${esc(plan.name)}</h2>
          <p class="muted small">${esc(plan.tagline)}</p>
          <p class="plan-price">${plan.monthly === null ? 'Custom' : plan.monthly === 0 ? '$0' : formatUsd(cents)}<small>${plan.monthly ? (b.period === 'year' ? ' / year' : ' / month') : plan.monthly === 0 ? ' forever' : ''}</small></p>
          <ul class="plan-features">${plan.features.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>
          ${action}
        </article>`;
    }).join('');
    const orders = d.orders.length
      ? `<section class="panel"><h2 class="mkt-h2">Payments</h2><div class="table-scroll"><table class="data-table"><thead><tr><th>Date</th><th>Plan</th><th>Amount</th><th>Status</th></tr></thead><tbody>
        ${d.orders.map((o) => `<tr><td class="small">${esc(formatDateTime(o.createdAt))}</td><td>${esc(planById(o.plan)?.name || o.plan)} · ${esc(PERIODS[o.period]?.label || o.period)}</td><td>${formatUsd(o.amountCents)}</td><td>${o.status === 'paid' ? '<span class="mkt-badge ok">Paid with Lyrpay</span>' : o.status === 'pending' ? `<button class="btn small" data-click="billing-check" data-id="${esc(o.id)}">Check payment</button>` : '<span class="muted small">Not paid</span>'}</td></tr>`).join('')}
      </tbody></table></div></section>`
      : '';
    return `
      <header class="page-head"><div><h1>Plan &amp; billing</h1><p>Pick the Lyrsoft plan for this workspace and pay from your Lyrpay balance: the same Lyr account you sign in with.</p></div></header>
      <section class="panel billing-current">
        <div><p class="muted small">Current plan</p><h2>${esc(current?.name || 'Free')}</h2>
        <p class="muted small">${d.plan.active ? `Paid through ${esc(formatDateTime(d.plan.paidThrough))}. Pay again before then to add more time.` : d.plan.lapsed ? `Your paid plan ended ${esc(formatDateTime(d.plan.paidThrough))}. Renew to keep every tool.` : 'Upgrade any time. Plans don’t renew by themselves; you approve each payment in Lyrpay.'}</p></div>
        <div class="seg" role="group" aria-label="Billing period">
          ${Object.entries(PERIODS).map(([id, p]) => `<button class="btn small${b.period === id ? ' primary' : ''}" data-click="billing-period" data-period="${id}">${p.label}${id === 'year' ? ' · 2 months free' : ''}</button>`).join('')}
        </div>
      </section>
      ${d.lyrpayReady ? '' : '<p class="muted small">Pay with Lyrpay is being switched on for Lyrsoft. Until then, contact us and we’ll set your plan up.</p>'}
      <div class="plan-grid">${cards}</div>
      <p class="muted small">No Lyrpay balance yet? Lyrpay lets you add money by card on the payment page. Need domains, DNS, CDN or security? They’re on <a href="https://www.lyrcloud.com/" target="_blank" rel="noopener">Lyrcloud</a> with the same account.</p>
      ${orders}`;
  }

  const clickActions = {
    'billing-period': (target) => {
      b.period = target.dataset.period;
      render();
    },
    'billing-pay': async (target) => {
      target.disabled = true;
      try {
        const { url } = await api('POST', path('/checkout'), { plan: target.dataset.plan, period: b.period });
        location.href = url;
      } catch (error) {
        toast(error.message);
        target.disabled = false;
      }
    },
    'billing-check': async (target) => {
      try {
        await api('POST', path(`/orders/${encodeURIComponent(target.dataset.id)}/check`));
        b.data = await api('GET', path());
        render();
      } catch (error) {
        toast(error.message);
      }
    },
  };

  // #/billing from the website's plans: one workspace goes straight to its billing page, several get a list.
  function pickView(me) {
    const list = (me?.workspaces || []).filter((w) => ['owner', 'admin'].includes(w.role));
    if (list.length === 1) {
      setTimeout(() => location.replace(`#/w/${encodeURIComponent(list[0].id)}/billing`), 0);
      return '<p class="loading">Opening Plan &amp; billing…</p>';
    }
    return `
      <header class="page-head"><div><h1>Plan &amp; billing</h1><p>Plans are per workspace. Pick the workspace to upgrade.</p></div></header>
      ${list.length ? `<div class="plan-grid">${list.map((w) => `<a class="plan-card" href="#/w/${encodeURIComponent(w.id)}/billing"><h2>${esc(w.name)}</h2><p class="muted small">You’re ${esc(w.role)}</p><span class="btn primary">Choose a plan →</span></a>`).join('')}</div>`
        : '<section class="panel empty"><h2>No workspace to upgrade yet</h2><p class="muted">Create a workspace first (you’ll be its owner), then pick a plan for it.</p><a class="btn primary" href="#/">Go to my workspaces</a></section>'}`;
  }

  return { load, ready, view, pickView, clickActions };
}
