// Getting started from lyrsoft.com, plus the plan gate and the showcase:
//   #/start/<tool>             signs-in visitors land here from the website's SaaS cards: makes sure they have a
//                              workspace (POST /start/workspace), then opens the tool in it
//   #/start/project?service=   "Start with AI": describe the project, AI plans it into a Lyrsoft Work board
//   #/showcase/submit          clients send work they built on the Lyr platforms, for the website's portfolio
//   #/admin/showcase           staff: partners and portfolio shown on lyrsoft.com (approve, add, hide, delete)
//   trial banner               on paid tools (plans.js FEATURE_PLAN): trial days left, or read-only after it
import { FEATURE_NAMES, FEATURE_PLAN, planById } from './plans.js';

const WORKSPACE_TOOLS = { work: '', marketing: 'marketing', hr: 'hr', growth: 'growth', finance: 'finance', ops: 'ops', seo: 'seo', ads: 'ads', billing: 'billing' };
const APP_TOOLS = { mail: '#/mail', chat: '#/chat', contacts: '#/contacts', meetings: '#/meetings', lyrchat: '/chat/' };
const SERVICES = ['Web application', 'Mobile app', 'SaaS product', 'AI integration', 'UI/UX design', 'DevOps & support'];
const BUDGETS = ['Not sure yet', 'Under $10k', '$10k – $50k', '$50k – $150k', '$150k+'];
const PLATFORMS = ['Lyrsoft', 'Lyrcloud', 'Lyrpay', 'Lyr Chat'];

export function createStart({ api, esc, toast, render, getMe, reloadMe }) {
  const s = { starting: null, error: '', project: null, busy: false, access: {}, showcase: null };

  // ---------------------------------------------------------------- start a tool

  async function startTool(tool) {
    if (s.starting === tool) return;
    s.starting = tool;
    s.error = '';
    try {
      if (APP_TOOLS[tool]) {
        location.replace(APP_TOOLS[tool].startsWith('#') ? APP_TOOLS[tool] : APP_TOOLS[tool]);
        return;
      }
      const { workspace } = await api('POST', '/start/workspace', {});
      if (workspace.created) await reloadMe();
      const page = WORKSPACE_TOOLS[tool] ?? '';
      location.replace(`#/w/${encodeURIComponent(workspace.id)}${page ? `/${page}` : ''}`);
    } catch (error) {
      s.error = error.message;
      render();
    } finally {
      s.starting = null;
    }
  }

  // ---------------------------------------------------------------- AI project start

  function projectView(route) {
    const service = route.params.get('service') || '';
    if (s.project) {
      const { plan, workspace, boardId, ai } = s.project;
      return `
        <header class="page-head"><div><h1>${esc(plan.title)}</h1><p>${ai ? 'Planned by AI' : 'Planned from our standard steps'} and saved as a board in ${esc(workspace.name)}. The Lyrsoft team has your brief and will reply within one business day.</p></div></header>
        <section class="panel">
          <p>${esc(plan.summary)}</p>
          <ol class="start-phases">${plan.phases.map((p) => `<li><b>${esc(p.name)}</b><ul>${p.tasks.map((t) => `<li>${esc(t.name)} <span class="muted small">· ${t.days} day${t.days === 1 ? '' : 's'}</span></li>`).join('')}</ul></li>`).join('')}</ol>
          ${plan.questions.length ? `<p class="muted small"><b>We’ll ask you:</b> ${plan.questions.map(esc).join(' · ')}</p>` : ''}
          <div class="row"><a class="btn primary" href="#/w/${encodeURIComponent(workspace.id)}/b/${encodeURIComponent(boardId)}">Open the project board →</a><a class="btn" href="#/w/${encodeURIComponent(workspace.id)}/billing">See plans</a><button class="btn ghost" data-click="start-again">Plan another</button></div>
        </section>`;
    }
    return `
      <header class="page-head"><div><h1>Start a project with AI</h1><p>Tell us what you want built. AI turns it into a plan and a project board in your workspace, and the Lyrsoft team gets your brief.</p></div></header>
      <form class="panel stack start-form" data-form="start-project">
        <label>What do you need?<select name="service">${SERVICES.map((x) => `<option${x === service ? ' selected' : ''}>${esc(x)}</option>`).join('')}</select></label>
        <label>Describe it<textarea name="brief" rows="6" required minlength="15" maxlength="3000" placeholder="For example: a booking app for our three clinics. Patients book and pay online, staff see the day's schedule, and we get reminders by SMS."></textarea></label>
        <label>Budget<select name="budget">${BUDGETS.map((x) => `<option>${esc(x)}</option>`).join('')}</select></label>
        <button class="btn primary"${s.busy ? ' disabled' : ''}>${s.busy ? 'Planning… (up to 30 seconds)' : '✨ Plan it with AI'}</button>
        ${s.error ? `<p class="form-error">${esc(s.error)}</p>` : ''}
      </form>`;
  }

  // ---------------------------------------------------------------- client work submission

  function submitView() {
    return `
      <header class="page-head"><div><h1>Show your work on lyrsoft.com</h1><p>Built something on Lyrsoft, Lyrcloud or Lyrpay? Send it in. Once our team checks it, it appears in the portfolio on lyrsoft.com.</p></div></header>
      <form class="panel stack start-form" data-form="showcase-submit">
        <label>Project name<input name="title" required maxlength="100" /></label>
        <label>Website<input name="url" type="url" required placeholder="https://" /></label>
        <label>What is it?<textarea name="description" rows="3" required minlength="10" maxlength="400"></textarea></label>
        <label>Company <span class="muted small">optional</span><input name="client" maxlength="100" /></label>
        <label>Picture or logo <span class="muted small">optional https:// link to an image</span><input name="imageUrl" type="url" placeholder="https://" /></label>
        <fieldset class="start-platforms"><legend>Built with</legend>${PLATFORMS.map((p) => `<label class="check"><input type="checkbox" name="platforms" value="${p}" /> ${p}</label>`).join('')}</fieldset>
        <button class="btn primary">Send for review</button>
      </form>`;
  }

  // ---------------------------------------------------------------- staff: showcase

  async function loadShowcase() {
    s.showcase = (await api('GET', '/admin/showcase')).entries;
  }

  function adminView() {
    const list = s.showcase || [];
    const badge = (x) => (x.status === 'live' ? '<span class="mkt-badge ok">Live</span>' : x.status === 'pending' ? '<span class="mkt-badge">Waiting for review</span>' : '<span class="muted small">Hidden</span>');
    return `
      <div class="segmented admin-tabs" role="tablist"><a href="#/admin">👥 Users</a><a href="#/admin/updates">✉ Update emails</a><a href="#/admin/showcase" aria-current="page">🏆 Showcase</a></div>
      <section class="panel">
        <div class="panel-head spread"><h2>Partners and portfolio on lyrsoft.com</h2><a class="btn small" href="https://lyrsoft.com/#showcase" target="_blank" rel="noopener">View on the site ↗</a></div>
        <p class="muted small">Live entries show on the website at once. Clients send their own work from #/showcase/submit; it waits here for review.</p>
        <form class="stack showcase-add" data-form="showcase-add">
          <div class="form-grid">
            <label>Type<select name="type"><option value="portfolio">Portfolio work</option><option value="partner">Partner company</option></select></label>
            <label>Name or title<input name="title" required maxlength="100" /></label>
            <label>Website<input name="url" type="url" placeholder="https://" /></label>
            <label>Picture or logo<input name="imageUrl" type="url" placeholder="https://" /></label>
          </div>
          <label>Description<input name="description" maxlength="400" /></label>
          <div class="form-grid">
            <label>Client <span class="muted small">portfolio</span><input name="client" maxlength="100" /></label>
            <label>Built by<select name="builtBy"><option value="lyrsoft">Lyrsoft</option><option value="client">A client, on our platforms</option></select></label>
            <label>Order <span class="muted small">lower shows first</span><input name="order" type="number" min="0" max="9999" value="100" /></label>
          </div>
          <fieldset class="start-platforms"><legend>Platforms</legend>${PLATFORMS.map((p) => `<label class="check"><input type="checkbox" name="platforms" value="${p}" /> ${p}</label>`).join('')}</fieldset>
          <button class="btn primary">Add and show it</button>
        </form>
      </section>
      <section class="panel">
        ${list.length ? `<div class="table-scroll"><table class="data-table"><thead><tr><th>Entry</th><th>Type</th><th>Status</th><th></th></tr></thead><tbody>
          ${list.map((x) => `<tr><td><b>${esc(x.title)}</b>${x.client ? ` · ${esc(x.client)}` : ''}<br><span class="muted small">${esc(x.description || '')}</span>${x.url ? `<br><a class="small" href="${esc(x.url)}" target="_blank" rel="noopener">${esc(x.url)}</a>` : ''}${x.submittedBy ? `<br><span class="muted small">Sent by ${esc(x.submittedBy)}</span>` : ''}</td>
            <td>${x.type === 'partner' ? 'Partner' : `Portfolio · ${x.builtBy === 'lyrsoft' ? 'Lyrsoft' : 'client'}`}</td><td>${badge(x)}</td>
            <td class="right">${x.status !== 'live' ? `<button class="btn small primary" data-click="showcase-status" data-id="${esc(x.id)}" data-status="live">Show</button>` : `<button class="btn small" data-click="showcase-status" data-id="${esc(x.id)}" data-status="hidden">Hide</button>`} <button class="btn small danger" data-click="showcase-delete" data-id="${esc(x.id)}">Delete</button></td></tr>`).join('')}
        </tbody></table></div>` : '<p class="muted">Nothing yet. Add your partners and best work above; the website hides these sections until there is something to show.</p>'}
      </section>`;
  }

  // ---------------------------------------------------------------- trial banner on paid tools

  async function loadAccess(ws) {
    if (!ws || s.access[ws]) return;
    try {
      s.access[ws] = await api('GET', `/workspaces/${encodeURIComponent(ws)}/access`);
    } catch {
      s.access[ws] = { features: {} };
    }
  }

  function banner(route) {
    if (!FEATURE_PLAN[route.view] || !route.ws) return '';
    const info = s.access[route.ws]?.features?.[route.view];
    if (!info || info.state === 'open') return '';
    const plan = planById(info.needs)?.name || 'a paid';
    const link = `#/w/${encodeURIComponent(route.ws)}/billing`;
    if (info.state === 'trial') {
      const days = Math.max(1, Math.ceil((Date.parse(info.trialEndsAt) - Date.now()) / 864e5));
      return `<div class="trial-banner">✨ Free trial of ${esc(FEATURE_NAMES[route.view])}: ${days} day${days === 1 ? '' : 's'} left. Keep it with the ${esc(plan)} plan. <a class="btn small primary" href="${link}">Choose a plan</a></div>`;
    }
    return `<div class="trial-banner locked">🔒 The free trial of ${esc(FEATURE_NAMES[route.view])} has ended. You can still see everything; to make changes, subscribe to ${esc(plan)} or higher. <a class="btn small primary" href="${link}">Subscribe with Lyrpay</a></div>`;
  }

  // ---------------------------------------------------------------- wiring

  async function load(route) {
    if (route.view === 'start') startTool(route.tool);
    if (route.view === 'admin' && route.tab === 'showcase') await loadShowcase();
    if (FEATURE_PLAN[route.view]) await loadAccess(route.ws);
  }

  const ready = (route) => !(route.view === 'admin' && route.tab === 'showcase') || Boolean(s.showcase);

  function view(route) {
    if (route.view === 'start') {
      return s.error
        ? `<section class="panel empty"><h2>Couldn’t get you started</h2><p>${esc(s.error)}</p><a class="btn primary" href="#/">Go to my workspaces</a></section>`
        : '<p class="loading">Setting up your workspace…</p>';
    }
    if (route.view === 'startProject') return projectView(route);
    if (route.view === 'showcaseSubmit') return submitView();
    if (route.view === 'admin' && route.tab === 'showcase') return adminView();
    return '';
  }

  const formActions = {
    'start-project': async (form, data) => {
      s.busy = true;
      s.error = '';
      render();
      try {
        s.project = await api('POST', '/start/project', Object.fromEntries(data));
        await reloadMe();
      } catch (error) {
        s.error = error.message;
      }
      s.busy = false;
      render();
    },
    'showcase-submit': async (form, data) => {
      try {
        await api('POST', '/showcase/submit', { ...Object.fromEntries(data), platforms: data.getAll('platforms') });
        form.reset();
        toast('Thanks! We’ll review it and add it to lyrsoft.com.');
      } catch (error) {
        toast(error.message);
      }
    },
    'showcase-add': async (form, data) => {
      try {
        await api('POST', '/admin/showcase', { ...Object.fromEntries(data), platforms: data.getAll('platforms'), status: 'live' });
        await loadShowcase();
        toast('Added to lyrsoft.com');
        render();
      } catch (error) {
        toast(error.message);
      }
    },
  };

  const clickActions = {
    'start-again': () => {
      s.project = null;
      render();
    },
    'showcase-status': async (target) => {
      try {
        await api('PATCH', `/admin/showcase/${encodeURIComponent(target.dataset.id)}`, { status: target.dataset.status });
        await loadShowcase();
        render();
      } catch (error) {
        toast(error.message);
      }
    },
    'showcase-delete': async (target) => {
      if (!confirm('Delete this entry from the showcase?')) return;
      await api('DELETE', `/admin/showcase/${encodeURIComponent(target.dataset.id)}`);
      await loadShowcase();
      render();
    },
  };

  return { load, ready, view, banner, formActions, clickActions };
}
