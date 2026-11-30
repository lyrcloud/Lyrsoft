// Lyr Drive (#/drive), Lyr Notes (#/notes) and Connections (#/connections), plugged into app.js like
// contacts.js. The API is api/work/drive.mjs and api/work/connect.mjs.
//
// Drive: upload (button, drag and drop, paste), folders, move, rename, star, Trash, share with people
// as viewers or editors (they get an email), a public link for a file, and send a file to a Lyr Chat
// chat or to Slack / Teams / Discord / Google Chat.
// Notes: Keep-style notes and checklists with colours, labels, pinning and archive, shared with people,
// sent to a chat or to another company's app.
// Connections: webhooks out to those apps, and a secret URL each app can post back into Lyr Chat or Notes.

const VIEWS = [['mine', '🗂', 'My Drive'], ['shared', '👥', 'Shared with me'], ['recent', '🕘', 'Recent'], ['starred', '⭐', 'Starred'], ['trash', '🗑', 'Trash']];
const KIND_ICON = { folder: '📁', image: '🖼', video: '🎬', audio: '🎵', pdf: '📕', sheet: '📊', slides: '📽', doc: '📄', archive: '🗜', text: '📝', file: '📎' };
const SERVICE_ICON = { slack: '💬', teams: '🟪', discord: '🎮', gchat: '🟩', webhook: '🔗' };
const NOTE_COLORS = ['default', 'yellow', 'green', 'blue', 'purple', 'pink', 'orange', 'gray'];
const sizeText = (n) => (!n ? '—' : n < 1024 ** 2 ? `${Math.max(1, Math.round(n / 1024))} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(2)} GB`);

export function createDrive({ api, esc, toast, render, go, formatDateTime, getMe }) {
  const D = { data: null, key: '', menu: null, q: '', uploads: [] };
  const N = { notes: null, q: '', label: '', archived: false };
  const C = { list: null, services: {}, chats: null };
  let route = null;

  const driveKey = (r) => `${r.params.get('view') || 'mine'}|${r.params.get('folder') || ''}|${D.q}`;
  const when = (iso) => (iso ? formatDateTime(iso) : '');

  async function loadDrive(force = false) {
    const key = driveKey(route);
    if (!force && D.data && D.key === key) return;
    const params = new URLSearchParams();
    if (route.params.get('view')) params.set('view', route.params.get('view'));
    if (route.params.get('folder')) params.set('folder', route.params.get('folder'));
    if (D.q) params.set('q', D.q);
    D.data = await api('GET', `/drive?${params}`);
    D.key = key;
  }

  async function load(next) {
    route = next;
    if (next.view === 'drive') {
      if (next.params.get('shared') === '1') return go('#/drive?view=shared');
      await loadDrive();
    }
    if (next.view === 'notes' && !N.notes) N.notes = (await api('GET', '/notes')).notes;
    if (next.view === 'connections' && !C.list) {
      const data = await api('GET', '/connections');
      C.list = data.connections;
      C.services = data.services;
    }
  }

  const ready = (r) => (r.view === 'drive' ? Boolean(D.data) : r.view === 'notes' ? Boolean(N.notes) : r.view === 'connections' ? Boolean(C.list) : true);

  function sidebarLinks(current) {
    const on = (v) => (current.view === v ? ' aria-current="page"' : '');
    return `
      <nav aria-label="Files and notes">
        <p class="nav-label">Files &amp; notes</p>
        <a href="#/drive"${on('drive')}><span class="nav-icon" aria-hidden="true">💾</span>Lyr Drive</a>
        <a href="#/notes"${on('notes')}><span class="nav-icon" aria-hidden="true">📝</span>Lyr Notes</a>
        <a href="#/connections"${on('connections')}><span class="nav-icon" aria-hidden="true">🔗</span>Slack, Teams &amp; more</a>
      </nav>`;
  }

  // ---------------------------------------------------------------- shared helpers

  function dialog(html, onSubmit, { wide = false } = {}) {
    const node = document.createElement('dialog');
    node.className = `dialog dr-dialog${wide ? ' wide' : ''}`;
    node.innerHTML = `<form>${html}<p class="dr-error" role="alert" hidden></p></form>`;
    document.body.append(node);
    node.addEventListener('close', () => node.remove());
    node.addEventListener('click', (e) => e.target.closest('[data-close]') && node.close());
    const form = node.querySelector('form');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const error = node.querySelector('.dr-error');
      error.hidden = true;
      const button = form.querySelector('button.primary[type="submit"], button.primary:not([type])');
      if (button) button.disabled = true;
      try {
        if ((await onSubmit?.(new FormData(form), form, e.submitter)) !== false) node.close();
      } catch (err) {
        error.textContent = err.message;
        error.hidden = false;
      }
      if (button) button.disabled = false;
    });
    node.showModal();
    return node;
  }

  async function chats() {
    if (!C.chats) C.chats = (await api('GET', '/drive/chats')).chats;
    return C.chats;
  }

  async function connections() {
    if (!C.list) {
      const data = await api('GET', '/connections');
      C.list = data.connections;
      C.services = data.services;
    }
    return C.list;
  }

  // Send something to a Lyr Chat chat or to a connected app. `send(target)` does the work.
  async function sendDialog(title, { chat, app }) {
    const [list, conns] = await Promise.all([chats(), connections()]);
    const out = conns.filter((c) => c.canSend);
    const node = dialog(`<h2>${esc(title)}</h2>
      ${app ? `<h3 class="dr-sub">Other companies’ apps</h3><div class="dr-pick">${out.map((c) => `<button type="button" class="dr-pick-row" data-to-app="${esc(c.id)}"><span aria-hidden="true">${SERVICE_ICON[c.service] || '🔗'}</span><b>${esc(c.name)}</b><small>${esc(c.serviceName)}</small></button>`).join('') || '<p class="muted small">No apps connected. <a href="#/connections">Connect Slack, Teams, Discord or Google Chat</a>.</p>'}</div>` : ''}
      ${chat ? `<h3 class="dr-sub">Lyr Chat</h3><input type="search" class="dr-filter" placeholder="Search chats" aria-label="Search chats" />
      <div class="dr-pick dr-chats">${list.map((c) => `<button type="button" class="dr-pick-row" data-to-chat="${esc(c.id)}" data-name="${esc(String(c.title).toLowerCase())}"><span aria-hidden="true">${c.type === 'group' ? '👥' : c.type === 'ws' ? '🏢' : '💬'}</span><b>${esc(c.title)}</b></button>`).join('') || '<p class="muted small">No chats yet.</p>'}</div>` : ''}
      <div class="row end"><button type="button" class="btn" data-close>Close</button></div>`);
    node.querySelector('.dr-filter')?.addEventListener('input', (e) => {
      const q = e.target.value.trim().toLowerCase();
      for (const row of node.querySelectorAll('.dr-chats .dr-pick-row')) row.hidden = q && !row.dataset.name.includes(q);
    });
    node.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-to-chat], [data-to-app]');
      if (!b) return;
      b.disabled = true;
      try {
        if (b.dataset.toChat) {
          await chat(b.dataset.toChat);
          toast('Sent to Lyr Chat');
        } else {
          await app(b.dataset.toApp);
          toast('Shared');
        }
        node.close();
      } catch (error) {
        toast(error.message);
        b.disabled = false;
      }
    });
  }

  // People shared with: add by email as viewer or editor, change or remove.
  function shareDialog({ title, shares, add, remove, extra = '' }) {
    let list = shares || [];
    const rows = () => list.map((s) => `<li><span>${esc(s.email)}</span><small>${s.role === 'editor' ? 'Can edit' : 'Can view'}</small><button type="button" class="btn small ghost danger" data-unshare="${esc(s.email)}">Remove</button></li>`).join('') || '<li class="muted">Only you.</li>';
    const node = dialog(`<h2>Share “${esc(title)}”</h2>
      <div class="dr-share-add"><input name="email" type="email" placeholder="Add people by email" autocomplete="off" />
        <select name="role"><option value="viewer">Can view</option><option value="editor">Can edit</option></select></div>
      <label>Message <small class="muted">(optional, sent in the email)</small><input name="message" maxlength="500" /></label>
      <h3 class="dr-sub">People with access</h3><ul class="dr-shares">${rows()}</ul>
      ${extra}
      <div class="row end"><button type="button" class="btn" data-close>Done</button><button class="btn primary">Share</button></div>`, async (data) => {
      list = await add(String(data.get('email')), String(data.get('role')), String(data.get('message') || ''));
      node.querySelector('.dr-shares').innerHTML = rows();
      node.querySelector('input[name="email"]').value = '';
      toast('Shared. They’ll get an email.');
      return false;
    });
    node.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-unshare]');
      if (!b) return;
      try {
        list = await remove(b.dataset.unshare);
        node.querySelector('.dr-shares').innerHTML = rows();
      } catch (error) {
        toast(error.message);
      }
    });
    return node;
  }

  // ---------------------------------------------------------------- Drive

  const find = (id) => D.data?.items.find((i) => i.id === id);

  async function upload(files) {
    const folderParent = route.params.get('folder') || null;
    for (const file of files) {
      const entry = { name: file.name, pct: 0 };
      D.uploads.push(entry);
      render();
      try {
        const slot = await api('POST', '/drive/uploads', { name: file.name, type: file.type || 'application/octet-stream', size: file.size, parent: folderParent });
        await new Promise((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          xhr.open('PUT', slot.url);
          xhr.setRequestHeader('content-type', slot.type);
          xhr.upload.onprogress = (e) => {
            entry.pct = e.lengthComputable ? Math.round((e.loaded / e.total) * 100) : 0;
            const node = document.querySelector(`[data-up="${CSS.escape(file.name)}"]`);
            if (node) node.style.width = `${entry.pct}%`;
          };
          xhr.onload = () => (xhr.status < 300 ? resolve() : reject(new Error(`Upload failed (${xhr.status}).`)));
          xhr.onerror = () => reject(new Error('Upload failed. Check your connection.'));
          xhr.send(file);
        });
        await api('POST', `/drive/${encodeURIComponent(slot.id)}/done`);
      } catch (error) {
        toast(`${file.name}: ${error.message}`);
      }
      D.uploads = D.uploads.filter((u) => u !== entry);
    }
    await loadDrive(true).catch(() => {});
    render();
  }

  function driveView() {
    const d = D.data;
    const view = route.params.get('view') || 'mine';
    const folder = d.folder;
    const canAdd = !['shared', 'recent', 'starred', 'trash'].includes(view) || (folder && folder.access !== 'viewer');
    const pct = Math.min(100, Math.round((d.used / d.quota) * 100));
    const crumbs = folder
      ? `<nav class="dr-crumbs" aria-label="Folder path"><a href="#/drive${view !== 'mine' ? `?view=${view}` : ''}">${esc(VIEWS.find(([v]) => v === view)?.[2] || 'My Drive')}</a>${d.crumbs.map((c) => ` › <a href="#/drive?folder=${encodeURIComponent(c.id)}">${esc(c.name)}</a>`).join('')} › <b>${esc(folder.name)}</b></nav>`
      : '';
    const items = d.items;
    return `
      <section class="dr-page" data-drop="drive">
        <header class="dr-head">
          <div><h1>💾 Lyr Drive</h1><p class="muted">Your files, shared with your team and the apps you use.</p></div>
          <div class="dr-actions">
            ${canAdd ? `<button class="btn" data-click="dr-folder">📁 New folder</button><label class="btn primary dr-upload">⬆ Upload<input type="file" multiple hidden data-change="dr-upload" /></label>` : ''}
          </div>
        </header>
        <div class="dr-layout">
          <aside class="dr-side">
            ${VIEWS.map(([v, ico, label]) => `<a href="#/drive${v === 'mine' ? '' : `?view=${v}`}"${!folder && view === v ? ' aria-current="page"' : ''}><span aria-hidden="true">${ico}</span>${label}</a>`).join('')}
            <div class="dr-quota"><div class="dr-quota-bar"><i style="width:${pct}%"></i></div><small>${sizeText(d.used)} of ${sizeText(d.quota)} used</small></div>
          </aside>
          <div class="dr-main">
            <div class="dr-toolbar">${crumbs || `<h2>${esc(VIEWS.find(([v]) => v === view)?.[2] || 'My Drive')}</h2>`}
              <input type="search" class="dr-search" placeholder="Search Drive" value="${esc(D.q)}" data-input="dr-search" aria-label="Search Drive" />
              ${view === 'trash' && items.length ? '<button class="btn small ghost danger" data-click="dr-empty-trash">Empty Trash</button>' : ''}
            </div>
            ${D.uploads.length ? `<div class="dr-uploads">${D.uploads.map((u) => `<div class="dr-up"><span>⬆ ${esc(u.name)}</span><div class="dr-up-bar"><i data-up="${esc(u.name)}" style="width:${u.pct}%"></i></div></div>`).join('')}</div>` : ''}
            ${view === 'trash' ? `<p class="muted small">Items in Trash are deleted for good after 30 days.</p>` : ''}
            ${items.length ? `<div class="dr-table" role="table">
              <div class="dr-row dr-th" role="row"><span>Name</span><span>Owner</span><span>Modified</span><span>Size</span><span></span></div>
              ${items.map(itemRow).join('')}</div>` : `<div class="dr-empty"><p class="dr-empty-ico" aria-hidden="true">${view === 'trash' ? '🗑' : '📂'}</p><p>${D.q ? 'Nothing matches.' : view === 'shared' ? 'Nothing has been shared with you yet.' : view === 'trash' ? 'Trash is empty.' : view === 'starred' ? 'Star files to find them here.' : 'Drop files here, or use Upload.'}</p></div>`}
          </div>
        </div>
      </section>`;
  }

  function itemRow(it) {
    const view = route.params.get('view') || 'mine';
    const icon = KIND_ICON[it.fileKind] || '📎';
    const tag = it.kind === 'folder' && !(view === 'trash') ? 'a' : 'button';
    const open = view === 'trash' ? 'type="button" disabled' : it.kind === 'folder' ? `href="#/drive?folder=${encodeURIComponent(it.id)}"` : `type="button" data-click="dr-open" data-id="${esc(it.id)}"`;
    const menu = D.menu === it.id;
    const trash = view === 'trash';
    const edit = it.access === 'owner' || it.access === 'editor';
    return `<div class="dr-row${menu ? ' open' : ''}" role="row">
      <${tag} class="dr-name" ${open}><span class="dr-ico" aria-hidden="true">${icon}</span><span>${esc(it.name)}</span>${it.starred ? '<span class="dr-badge" title="Starred">⭐</span>' : ''}${it.shared ? '<span class="dr-badge" title="Shared">👥</span>' : ''}</${tag}>
      <span class="muted">${esc(it.ownerName)}</span>
      <span class="muted">${esc(when(it.updatedAt))}</span>
      <span class="muted">${it.kind === 'folder' ? '—' : sizeText(it.size)}</span>
      <span class="dr-row-actions"><button class="btn small ghost" data-click="dr-menu" data-id="${esc(it.id)}" aria-label="Actions for ${esc(it.name)}">⋯</button></span>
      ${menu ? `<div class="dr-menu" role="menu">${trash
        ? `<button data-click="dr-restore" data-id="${esc(it.id)}">↩ Restore</button><button class="danger" data-click="dr-delete-forever" data-id="${esc(it.id)}">🗑 Delete forever</button>`
        : `${it.kind === 'file' ? `<button data-click="dr-open" data-id="${esc(it.id)}">👁 Open</button><button data-click="dr-download" data-id="${esc(it.id)}">⬇ Download</button><button data-click="dr-send" data-id="${esc(it.id)}">💬 Send to chat or app</button>` : ''}
          ${it.access === 'owner' ? `<button data-click="dr-share" data-id="${esc(it.id)}">👥 Share</button>` : ''}
          ${edit ? `<button data-click="dr-rename" data-id="${esc(it.id)}">✎ Rename</button><button data-click="dr-move" data-id="${esc(it.id)}">➜ Move</button>` : ''}
          ${it.access === 'owner' ? `<button data-click="dr-star" data-id="${esc(it.id)}">${it.starred ? '☆ Unstar' : '⭐ Star'}</button><button class="danger" data-click="dr-trash" data-id="${esc(it.id)}">🗑 Move to Trash</button>` : ''}`}</div>` : ''}
    </div>`;
  }

  async function act(fn) {
    try {
      await fn();
    } catch (error) {
      toast(error.message);
    }
  }
  const reloadDrive = async () => {
    D.menu = null;
    await loadDrive(true);
    render();
  };

  async function pickFolder(item) {
    // Folders of the same owner, from the top down.
    const all = [];
    const walk = async (parent, depth) => {
      if (depth > 6) return;
      const { items } = await api('GET', `/drive${parent ? `?folder=${encodeURIComponent(parent)}` : ''}`);
      for (const f of items.filter((x) => x.kind === 'folder' && x.id !== item.id)) {
        all.push({ ...f, depth });
        await walk(f.id, depth + 1);
      }
    };
    await walk(null, 0);
    return new Promise((resolve) => {
      const node = dialog(`<h2>Move “${esc(item.name)}”</h2><div class="dr-pick">
        <label class="dr-pick-row"><input type="radio" name="to" value="" ${!item.parent ? 'checked' : ''} /> <b>🗂 My Drive</b></label>
        ${all.map((f) => `<label class="dr-pick-row" style="padding-left:${12 + f.depth * 18}px"><input type="radio" name="to" value="${esc(f.id)}"${item.parent === f.id ? ' checked' : ''} /> 📁 ${esc(f.name)}</label>`).join('')}</div>
        <div class="row end"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Move here</button></div>`, (data) => resolve(String(data.get('to') ?? '')));
      node.addEventListener('close', () => resolve(null));
    });
  }

  const driveActions = {
    'dr-menu': (t) => {
      D.menu = D.menu === t.dataset.id ? null : t.dataset.id;
      render();
    },
    'dr-folder': () => dialog('<h2>New folder</h2><label>Name<input name="name" maxlength="200" required value="Untitled folder" /></label><div class="row end"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Create</button></div>', async (data) => {
      await api('POST', '/drive/folders', { name: data.get('name'), parent: route.params.get('folder') || null });
      await reloadDrive();
    }),
    'dr-open': (t) => act(async () => {
      const { url } = await api('GET', `/drive/${encodeURIComponent(t.dataset.id)}/url`);
      window.open(url, '_blank', 'noopener');
    }),
    'dr-download': (t) => act(async () => {
      const { download } = await api('GET', `/drive/${encodeURIComponent(t.dataset.id)}/url`);
      location.href = download;
    }),
    'dr-rename': (t) => {
      const it = find(t.dataset.id);
      dialog(`<h2>Rename</h2><label>Name<input name="name" maxlength="200" required value="${esc(it.name)}" /></label><div class="row end"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Save</button></div>`, async (data) => {
        await api('PATCH', `/drive/${encodeURIComponent(it.id)}`, { name: data.get('name') });
        await reloadDrive();
      });
    },
    'dr-move': (t) => act(async () => {
      const it = find(t.dataset.id);
      const to = await pickFolder(it);
      if (to === null) return;
      await api('PATCH', `/drive/${encodeURIComponent(it.id)}`, { parent: to || null });
      toast('Moved');
      await reloadDrive();
    }),
    'dr-star': (t) => act(async () => {
      const it = find(t.dataset.id);
      await api('PATCH', `/drive/${encodeURIComponent(it.id)}`, { starred: !it.starred });
      await reloadDrive();
    }),
    'dr-trash': (t) => act(async () => {
      await api('DELETE', `/drive/${encodeURIComponent(t.dataset.id)}`);
      toast('Moved to Trash');
      await reloadDrive();
    }),
    'dr-restore': (t) => act(async () => {
      await api('POST', `/drive/${encodeURIComponent(t.dataset.id)}/restore`);
      toast('Restored');
      await reloadDrive();
    }),
    'dr-delete-forever': (t) => act(async () => {
      if (!confirm('Delete this for good? It can’t be undone.')) return;
      await api('DELETE', `/drive/${encodeURIComponent(t.dataset.id)}?forever=1`);
      await reloadDrive();
    }),
    'dr-empty-trash': () => act(async () => {
      if (!confirm('Delete everything in Trash for good?')) return;
      await api('DELETE', '/drive/trash');
      await reloadDrive();
    }),
    'dr-send': (t) => {
      const it = find(t.dataset.id);
      D.menu = null;
      render();
      act(() => sendDialog(`Send “${it.name}”`, {
        chat: (conv) => api('POST', `/drive/${encodeURIComponent(it.id)}/send`, { conv }),
        app: (id) => api('POST', `/connections/${encodeURIComponent(id)}/send`, { from: { drive: it.id } }),
      }));
    },
    'dr-share': (t) => {
      const it = find(t.dataset.id);
      const path = `/drive/${encodeURIComponent(it.id)}`;
      let link = it.link;
      const linkHtml = () => (it.kind !== 'file' ? '' : link
        ? `<p class="dr-link"><code>${esc(link)}</code></p><div class="row"><button type="button" class="btn small" data-link="copy">⧉ Copy link</button><button type="button" class="btn small ghost danger" data-link="off">Turn off link</button></div>`
        : '<button type="button" class="btn small" data-link="on">🔗 Anyone with the link can download</button>');
      const node = shareDialog({
        title: it.name,
        shares: it.shares,
        add: async (email, role, message) => (await api('POST', `${path}/share`, { email, role, message })).shares,
        remove: async (email) => (await api('DELETE', `${path}/share/${encodeURIComponent(email)}`)).shares,
        extra: it.kind === 'file' ? `<h3 class="dr-sub">Link</h3><div class="dr-link-box">${linkHtml()}</div>` : '<p class="muted small">Everything inside the folder is shared too.</p>',
      });
      node.addEventListener('click', (e) => {
        const b = e.target.closest('[data-link]');
        if (!b) return;
        act(async () => {
          if (b.dataset.link === 'copy') {
            await navigator.clipboard.writeText(link);
            return toast('Link copied');
          }
          link = (await api('POST', `${path}/link`, { on: b.dataset.link === 'on' })).link;
          node.querySelector('.dr-link-box').innerHTML = linkHtml();
        });
      });
      node.addEventListener('close', () => reloadDrive().catch(() => {}));
    },
  };

  // Drag files onto the Drive page to upload them.
  for (const type of ['dragover', 'drop']) {
    document.addEventListener(type, (e) => {
      if (route?.view !== 'drive' || !e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
      if (type === 'drop' && e.dataTransfer.files.length) upload([...e.dataTransfer.files]);
    });
  }

  // ---------------------------------------------------------------- Notes

  function notesView() {
    const q = N.q.trim().toLowerCase();
    const labels = [...new Set(N.notes.flatMap((n) => n.labels))].sort();
    const list = N.notes.filter((n) => n.archived === N.archived && (!N.label || n.labels.includes(N.label)) && (!q || `${n.title}\n${n.body}\n${(n.checklist || []).map((c) => c.text).join('\n')}`.toLowerCase().includes(q)));
    const pinned = list.filter((n) => n.pinned);
    const rest = list.filter((n) => !n.pinned);
    return `
      <section class="dr-page">
        <header class="dr-head"><div><h1>📝 Lyr Notes</h1><p class="muted">Notes and checklists you can share with people, send to a chat, or post to Slack and Teams.</p></div>
          <div class="dr-actions"><button class="btn primary" data-click="nt-new">＋ New note</button><button class="btn" data-click="nt-new" data-list="1">☑ New list</button></div></header>
        <div class="nt-bar">
          <input type="search" class="dr-search" placeholder="Search notes" value="${esc(N.q)}" data-input="nt-search" aria-label="Search notes" />
          <div class="nt-filters">
            <button class="chip${!N.label && !N.archived ? ' on' : ''}" data-click="nt-filter" data-label="">All notes</button>
            ${labels.map((l) => `<button class="chip${N.label === l ? ' on' : ''}" data-click="nt-filter" data-label="${esc(l)}">🏷 ${esc(l)}</button>`).join('')}
            <button class="chip${N.archived ? ' on' : ''}" data-click="nt-archived">🗄 Archive</button>
          </div>
        </div>
        ${pinned.length ? `<h2 class="nt-h">📌 Pinned</h2><div class="nt-grid">${pinned.map(noteCard).join('')}</div>` : ''}
        ${pinned.length && rest.length ? '<h2 class="nt-h">Others</h2>' : ''}
        <div class="nt-grid">${rest.map(noteCard).join('')}</div>
        ${list.length ? '' : `<div class="dr-empty"><p class="dr-empty-ico" aria-hidden="true">📝</p><p>${q || N.label ? 'No notes match.' : N.archived ? 'No archived notes.' : 'Notes you add appear here.'}</p></div>`}
      </section>`;
  }

  function noteCard(n) {
    const checklist = n.checklist?.length ? `<ul class="nt-check">${n.checklist.slice(0, 8).map((c) => `<li class="${c.done ? 'done' : ''}">${c.done ? '☑' : '☐'} ${esc(c.text)}</li>`).join('')}${n.checklist.length > 8 ? `<li class="muted">+${n.checklist.length - 8} more</li>` : ''}</ul>` : '';
    return `<article class="nt-card c-${esc(n.color)}" data-click="nt-open" data-id="${esc(n.id)}" tabindex="0">
      ${n.title ? `<h3>${esc(n.title)}</h3>` : ''}
      ${n.body ? `<p>${esc(n.body.slice(0, 600))}${n.body.length > 600 ? '…' : ''}</p>` : ''}
      ${checklist}
      <footer>${n.labels.map((l) => `<span class="nt-label">${esc(l)}</span>`).join('')}${n.shared ? '<span class="nt-label" title="Shared">👥 Shared</span>' : ''}${n.access !== 'owner' ? `<span class="nt-label">From ${esc(n.ownerName || n.owner)}</span>` : ''}${n.source ? `<span class="nt-label">via ${esc(n.source)}</span>` : ''}</footer>
    </article>`;
  }

  function noteEditor(note, { list = false } = {}) {
    let n = note || { id: null, title: '', body: '', checklist: list ? [] : null, color: 'default', labels: [], pinned: false, archived: false, access: 'owner', shares: [] };
    const editable = n.access !== 'viewer';
    const checklistHtml = () => (n.checklist ? `<ul class="nt-edit-check">${n.checklist.map((c, i) => `<li><input type="checkbox" data-ci="${i}"${c.done ? ' checked' : ''}${editable ? '' : ' disabled'} /><input class="nt-ci-text" data-ct="${i}" value="${esc(c.text)}" maxlength="500"${editable ? '' : ' readonly'} /><button type="button" class="btn small ghost" data-cdel="${i}" aria-label="Remove item">✕</button></li>`).join('')}</ul>${editable ? '<button type="button" class="btn small ghost" data-cadd>＋ List item</button>' : ''}` : '');
    const node = dialog(`
      <div class="nt-editor c-${esc(n.color)}">
        <input name="title" class="nt-title" placeholder="Title" maxlength="200" value="${esc(n.title)}"${editable ? '' : ' readonly'} />
        ${n.checklist ? '' : `<textarea name="body" class="nt-body" rows="8" placeholder="Take a note…"${editable ? '' : ' readonly'}>${esc(n.body)}</textarea>`}
        <div class="nt-checklist">${checklistHtml()}</div>
        ${editable ? `<label class="nt-labels">🏷 Labels <input name="labels" placeholder="work, ideas" value="${esc(n.labels.join(', '))}" /></label>
        <div class="nt-colors">${NOTE_COLORS.map((c) => `<label class="nt-swatch c-${c}" title="${c}"><input type="radio" name="color" value="${c}"${n.color === c ? ' checked' : ''} /></label>`).join('')}</div>` : `<p class="muted small">Shared with you by ${esc(n.ownerName || n.owner)}. You can view it.</p>`}
      </div>
      <div class="nt-tools">
        ${editable ? `<label class="cv-check"><input type="checkbox" name="pinned"${n.pinned ? ' checked' : ''} /> 📌 Pin</label><label class="cv-check"><input type="checkbox" name="archived"${n.archived ? ' checked' : ''} /> 🗄 Archive</label>
        <button type="button" class="btn small ghost" data-nt="toggle-list">${n.checklist ? '📄 Text' : '☑ Checklist'}</button>` : ''}
        ${n.id ? `<button type="button" class="btn small ghost" data-nt="send">💬 Send</button>${n.access === 'owner' ? '<button type="button" class="btn small ghost" data-nt="share">👥 Share</button><button type="button" class="btn small ghost danger" data-nt="delete">🗑 Delete</button>' : '<button type="button" class="btn small ghost" data-nt="leave">Remove from my notes</button>'}` : ''}
        <small class="muted">${n.updatedAt ? `Edited ${esc(when(n.updatedAt))}${n.updatedBy && n.updatedBy !== getMe()?.email ? ` by ${esc(n.updatedBy)}` : ''}` : ''}</small>
      </div>
      <div class="row end"><button type="button" class="btn" data-close>Close</button>${editable ? '<button class="btn primary">Save</button>' : ''}</div>`, async (data) => {
      if (!editable) return;
      await save(data);
    }, { wide: true });

    const collect = (data) => ({
      title: String(data.get('title') || ''),
      ...(n.checklist ? { checklist: n.checklist, body: '' } : { body: String(data.get('body') || ''), checklist: null }),
      color: String(data.get('color') || n.color),
      labels: String(data.get('labels') || '').split(',').map((l) => l.trim()).filter(Boolean),
      pinned: data.get('pinned') === 'on',
      archived: data.get('archived') === 'on',
    });
    async function save(data) {
      const fields = collect(data);
      if (!n.id && !fields.title.trim() && !fields.body.trim() && !fields.checklist?.length) return;
      const { note: saved } = n.id ? await api('PATCH', `/notes/${encodeURIComponent(n.id)}`, fields) : await api('POST', '/notes', fields);
      n = saved;
      N.notes = [saved, ...N.notes.filter((x) => x.id !== saved.id)];
      render();
    }
    const form = node.querySelector('form');
    const redrawList = () => (node.querySelector('.nt-checklist').innerHTML = checklistHtml());
    node.addEventListener('input', (e) => {
      if (e.target.dataset.ct !== undefined) n.checklist[Number(e.target.dataset.ct)].text = e.target.value;
      if (e.target.name === 'color') node.querySelector('.nt-editor').className = `nt-editor c-${e.target.value}`;
    });
    node.addEventListener('change', (e) => {
      if (e.target.dataset.ci !== undefined) n.checklist[Number(e.target.dataset.ci)].done = e.target.checked;
    });
    node.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target.dataset.ct !== undefined) {
        e.preventDefault();
        n.checklist.splice(Number(e.target.dataset.ct) + 1, 0, { text: '', done: false });
        redrawList();
        node.querySelector(`[data-ct="${Number(e.target.dataset.ct) + 1}"]`)?.focus();
      }
    });
    node.addEventListener('click', (e) => {
      const b = e.target.closest('[data-cadd], [data-cdel], [data-nt]');
      if (!b) return;
      if (b.dataset.cadd !== undefined) {
        n.checklist.push({ text: '', done: false });
        redrawList();
        node.querySelector(`[data-ct="${n.checklist.length - 1}"]`)?.focus();
        return;
      }
      if (b.dataset.cdel !== undefined) {
        n.checklist.splice(Number(b.dataset.cdel), 1);
        return redrawList();
      }
      const what = b.dataset.nt;
      act(async () => {
        if (what === 'toggle-list') {
          const body = form.querySelector('[name="body"]');
          if (n.checklist) {
            n = { ...n, ...collect(new FormData(form)), body: n.checklist.map((c) => c.text).join('\n'), checklist: null };
          } else {
            n = { ...n, ...collect(new FormData(form)), checklist: String(body?.value || '').split('\n').map((t) => t.trim()).filter(Boolean).map((text) => ({ text, done: false })), body: '' };
          }
          node.close();
          noteEditor(n);
          return;
        }
        if (what === 'delete') {
          if (!confirm('Delete this note for good?')) return;
          await api('DELETE', `/notes/${encodeURIComponent(n.id)}`);
          N.notes = N.notes.filter((x) => x.id !== n.id);
          node.close();
          return render();
        }
        if (what === 'leave') {
          await api('DELETE', `/notes/${encodeURIComponent(n.id)}/share/${encodeURIComponent(getMe().email)}`);
          N.notes = N.notes.filter((x) => x.id !== n.id);
          node.close();
          return render();
        }
        if (editable) await save(new FormData(form));
        if (what === 'send') {
          return sendDialog(`Send “${n.title || 'note'}”`, {
            chat: (conv) => api('POST', `/notes/${encodeURIComponent(n.id)}/send`, { conv }),
            app: (id) => api('POST', `/connections/${encodeURIComponent(id)}/send`, { from: { note: n.id } }),
          });
        }
        if (what === 'share') {
          shareDialog({
            title: n.title || 'Untitled note',
            shares: n.shares,
            add: async (email, role, message) => (n.shares = (await api('POST', `/notes/${encodeURIComponent(n.id)}/share`, { email, role, message })).shares),
            remove: async (email) => (n.shares = (await api('DELETE', `/notes/${encodeURIComponent(n.id)}/share/${encodeURIComponent(email)}`)).shares),
          });
        }
      });
    });
    setTimeout(() => node.querySelector(n.checklist && !n.title ? '.nt-title' : n.checklist ? '[data-ct]' : '.nt-body')?.focus());
  }

  const noteActions = {
    'nt-new': (t) => noteEditor(null, { list: t.dataset.list === '1' }),
    'nt-open': (t) => noteEditor(N.notes.find((n) => n.id === t.dataset.id)),
    'nt-filter': (t) => {
      N.label = t.dataset.label;
      N.archived = false;
      render();
    },
    'nt-archived': () => {
      N.archived = !N.archived;
      N.label = '';
      render();
    },
  };

  // ---------------------------------------------------------------- Connections

  function connectionsView() {
    const list = C.list;
    return `
      <section class="dr-page">
        <header class="dr-head"><div><h1>🔗 Slack, Teams &amp; more</h1><p class="muted">Share Lyr Chat messages, notes and Drive files with the apps other companies use, and let those apps send back into Lyrsoft.</p></div>
          <div class="dr-actions"><button class="btn primary" data-click="cn-add">＋ Connect an app</button></div></header>
        <div class="cn-services">${Object.entries(C.services).filter(([k]) => k !== 'webhook').map(([k, s]) => `<button class="cn-service" data-click="cn-add" data-service="${k}"><span aria-hidden="true">${SERVICE_ICON[k]}</span><b>${esc(s.name)}</b><small>Send and receive</small></button>`).join('')}
          <button class="cn-service" data-click="cn-add" data-service="webhook"><span aria-hidden="true">🔗</span><b>Any app or Zapier</b><small>Receive by webhook</small></button></div>
        <h2 class="nt-h">Your connections</h2>
        ${list.length ? `<div class="cn-list">${list.map(connCard).join('')}</div>` : '<div class="dr-empty"><p class="dr-empty-ico" aria-hidden="true">🔌</p><p>Nothing connected yet. Pick an app above.</p></div>'}
        <section class="cn-help">
          <h2 class="nt-h">How it works</h2>
          <ul>
            <li><b>Lyrsoft → their app.</b> Paste the app’s incoming-webhook URL. Then use <b>↗ Share…</b> on a chat message, <b>💬 Send</b> on a note, or <b>Send to chat or app</b> on a Drive file.</li>
            <li><b>Their app → Lyrsoft.</b> Turn on “Receive”. Lyrsoft gives you a secret URL. In Slack, make a slash command (or a Workflow “Send a web request”) with that URL; in Teams, an outgoing webhook; in Google Chat, an app’s HTTP endpoint; or POST <code>{"text":"…"}</code> from anything. Messages land in the Lyr Chat chat or Lyr Notes you pick.</li>
            <li>Keep both URLs secret. Reset the receive URL if it leaks.</li>
          </ul>
        </section>
      </section>`;
  }

  function targetName(t) {
    if (!t) return '';
    if (t.type === 'notes') return '📝 Lyr Notes';
    return `💬 ${C.chats?.find((c) => c.id === t.conv)?.title || 'a Lyr Chat chat'}`;
  }

  function connCard(c) {
    return `<article class="cn-card">
      <header><span class="cn-ico" aria-hidden="true">${SERVICE_ICON[c.service] || '🔗'}</span><div><b>${esc(c.name)}</b><small class="muted">${esc(c.serviceName)}</small></div></header>
      ${c.canSend ? `<p class="small">➜ Sends to <code>${esc(c.url)}</code>${c.lastSentAt ? ` · last ${esc(when(c.lastSentAt))}` : ''}</p>` : ''}
      ${c.inbound ? `<p class="small">⬅ Receives into <b>${esc(targetName(c.target))}</b>${c.lastReceivedAt ? ` · last ${esc(when(c.lastReceivedAt))}` : ''}</p><div class="cn-url"><code>${esc(c.inbound)}</code><button class="btn small" data-click="cn-copy" data-url="${esc(c.inbound)}">⧉ Copy</button></div>` : ''}
      <div class="row">
        ${c.canSend ? `<button class="btn small" data-click="cn-test" data-id="${esc(c.id)}">👋 Send test</button><button class="btn small" data-click="cn-post" data-id="${esc(c.id)}">✉ Post a message</button>` : ''}
        <button class="btn small ghost" data-click="cn-edit" data-id="${esc(c.id)}">⚙ Settings</button>
        <button class="btn small ghost danger" data-click="cn-delete" data-id="${esc(c.id)}">Disconnect</button>
      </div>
    </article>`;
  }

  async function connectionForm(existing, service = 'slack') {
    const list = await chats();
    const svc = existing?.service || service;
    const target = existing?.target || { type: 'notes' };
    const options = `<option value="notes"${target.type === 'notes' ? ' selected' : ''}>📝 Lyr Notes</option>${list.map((c) => `<option value="${esc(c.id)}"${target.conv === c.id ? ' selected' : ''}>💬 ${esc(c.title)}</option>`).join('')}`;
    const node = dialog(`<h2>${existing ? `Settings: ${esc(existing.name)}` : 'Connect an app'}</h2>
      ${existing ? '' : `<label>App<select name="service">${Object.entries(C.services).map(([k, s]) => `<option value="${k}"${k === svc ? ' selected' : ''}>${esc(s.name)}</option>`).join('')}</select></label>`}
      <p class="muted small cn-howto">${esc(C.services[svc]?.help || '')}</p>
      <label>Name<input name="name" maxlength="80" value="${esc(existing?.name || C.services[svc]?.name || '')}" placeholder="e.g. Acme Slack #general" /></label>
      <label class="cn-url-field"${svc === 'webhook' ? ' hidden' : ''}>Webhook URL ${existing?.canSend ? '<small class="muted">(leave empty to keep the current one)</small>' : ''}<input name="url" type="url" autocomplete="off" placeholder="https://…" /></label>
      <label class="cv-check"><input type="checkbox" name="inbound"${existing?.inbound || svc === 'webhook' ? ' checked' : ''}${svc === 'webhook' ? ' disabled' : ''} /> Receive messages from this app too</label>
      <label>Deliver what it sends to<select name="target">${options}</select></label>
      ${existing?.inbound ? '<label class="cv-check"><input type="checkbox" name="reset" /> Make a new receive URL (the old one stops working)</label>' : ''}
      <div class="row end"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">${existing ? 'Save' : 'Connect'}</button></div>`, async (data) => {
      const chosen = String(data.get('target'));
      const body = {
        name: data.get('name'),
        inbound: svc === 'webhook' || data.get('inbound') === 'on',
        target: chosen === 'notes' ? { type: 'notes' } : { type: 'chat', conv: chosen },
        ...(data.get('reset') === 'on' ? { reset: true } : {}),
      };
      const url = String(data.get('url') || '').trim();
      if (url || !existing) body.url = url;
      if (existing) await api('PATCH', `/connections/${encodeURIComponent(existing.id)}`, body);
      else await api('POST', '/connections', { ...body, service: String(data.get('service') || svc) });
      C.list = null;
      await connections();
      render();
      toast(existing ? 'Saved' : 'Connected');
    });
    node.querySelector('select[name="service"]')?.addEventListener('change', (e) => {
      const k = e.target.value;
      node.querySelector('.cn-howto').textContent = C.services[k]?.help || '';
      node.querySelector('.cn-url-field').hidden = k === 'webhook';
      const name = node.querySelector('input[name="name"]');
      if (Object.values(C.services).some((s) => s.name === name.value) || !name.value) name.value = C.services[k]?.name || '';
      const inbound = node.querySelector('input[name="inbound"]');
      inbound.disabled = k === 'webhook';
      if (k === 'webhook') inbound.checked = true;
    });
  }

  const connActions = {
    'cn-add': (t) => act(() => connectionForm(null, t.dataset.service || 'slack')),
    'cn-edit': (t) => act(() => connectionForm(C.list.find((c) => c.id === t.dataset.id))),
    'cn-delete': (t) => act(async () => {
      if (!confirm('Disconnect this app? Its receive URL stops working.')) return;
      await api('DELETE', `/connections/${encodeURIComponent(t.dataset.id)}`);
      C.list = C.list.filter((c) => c.id !== t.dataset.id);
      render();
    }),
    'cn-test': (t) => act(async () => {
      await api('POST', `/connections/${encodeURIComponent(t.dataset.id)}/test`);
      toast('Test message sent. Check the channel.');
    }),
    'cn-copy': (t) => act(async () => {
      await navigator.clipboard.writeText(t.dataset.url);
      toast('Copied');
    }),
    'cn-post': (t) => {
      const c = C.list.find((x) => x.id === t.dataset.id);
      dialog(`<h2>Post to ${esc(c.name)}</h2><label>Message<textarea name="text" rows="5" maxlength="3500" required></textarea></label><div class="row end"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Post</button></div>`, async (data) => {
        await api('POST', `/connections/${encodeURIComponent(c.id)}/send`, { text: data.get('text') });
        toast('Posted');
      });
    },
  };

  // ---------------------------------------------------------------- wiring

  function view(r) {
    if (r.view === 'drive') return driveView();
    if (r.view === 'notes') return notesView();
    if (r.view === 'connections') {
      if (!C.chats) chats().then(() => route?.view === 'connections' && render()).catch(() => {});
      return connectionsView();
    }
    return '';
  }

  let searchTimer = null;
  const inputActions = {
    'dr-search': (input) => {
      D.q = input.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(async () => {
        await loadDrive(true).catch(() => {});
        render();
        const next = document.querySelector('.dr-search');
        next?.focus();
        next?.setSelectionRange(next.value.length, next.value.length);
      }, 300);
    },
    'nt-search': (input) => {
      N.q = input.value;
      const pos = input.selectionStart;
      render();
      const next = document.querySelector('.dr-search');
      next?.focus();
      next?.setSelectionRange(pos, pos);
    },
  };

  const changeActions = {
    'dr-upload': (input) => {
      const files = [...input.files];
      input.value = '';
      if (files.length) upload(files);
    },
  };

  // Paste files (screenshots) onto the Drive page.
  document.addEventListener('paste', (e) => {
    if (route?.view !== 'drive' || e.target.closest?.('input, textarea')) return;
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) {
      e.preventDefault();
      upload(files);
    }
  });

  return {
    load,
    ready,
    view,
    sidebarLinks,
    clickActions: { ...driveActions, ...noteActions, ...connActions },
    changeActions,
    inputActions,
  };
}
