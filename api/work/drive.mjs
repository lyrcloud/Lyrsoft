// Lyr Drive and Lyr Notes, mounted on the work API (index.mjs). Rules live in drive-model.mjs.
//
// Drive: files and folders in the mail bucket under drive/<id>/, owned by one person. Everything inside
// a folder belongs to the folder's owner (and counts toward their space), whoever uploaded it.
//   GET    /drive?view=mine|shared|starred|recent|trash&folder=<id>&q=   a folder's contents, or a list
//   POST   /drive/folders                    { name, parent }
//   POST   /drive/uploads                    { name, type, size, parent } → { id, url } (PUT the file there)
//   POST   /drive/{id}/done                  the upload finished
//   PATCH  /drive/{id}                       { name?, parent?, starred? }
//   DELETE /drive/{id}[?forever=1]           to Trash (or for good, from Trash)      POST /drive/{id}/restore
//   DELETE /drive/trash                      empty Trash
//   GET    /drive/{id}/url                   short-lived view and download links
//   POST   /drive/{id}/share                 { email, role }      DELETE /drive/{id}/share/{email}
//   POST   /drive/{id}/link                  { on } a link anyone can open (files) → /public/drive/<token>
//   POST   /drive/{id}/send                  { conv, text } send to a Lyr Chat chat
//   POST   /drive/from-chat                  { conv, id, at, index, parent } save a chat file to Drive
// Notes:
//   GET    /notes        POST /notes        PATCH /notes/{id}        DELETE /notes/{id}
//   POST   /notes/{id}/share { email, role }      DELETE /notes/{id}/share/{email}
//   POST   /notes/{id}/send  { conv } post the note into a chat
//
// Keys:
//   DRIVE#<id>   META            item           GSI1: DRIVEUSER#<owner> / <id>
//   DRIVE#<id>   SHARE#<email>   shared with    GSI1: DRIVESHARE#<email> / <id>
//   DRIVELINK#<token> META       { id } a file's public link
//   NOTE#<id>    META            note           GSI1: NOTEUSER#<owner> / <id>
//   NOTE#<id>    SHARE#<email>   shared with    GSI1: NOTESHARE#<email> / <id>
import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { randomBytes } from 'node:crypto';
import { safeFilename } from '../mail/model.mjs';
import {
  accessOf,
  ancestors,
  canEdit,
  canMoveInto,
  cleanEmail,
  cleanName,
  cleanNote,
  cleanRole,
  descendants,
  DRIVE_QUOTA_BYTES,
  FILE_BYTES_MAX,
  fileKind,
  ITEM_ID_RE,
  noteText,
  TRASH_DAYS,
  upsertShare,
  usedBytes,
} from './drive-model.mjs';

const LINK_RE = /^[A-Za-z0-9_-]{24}$/;
const CHAT_FILE_MAX = 25 * 1024 * 1024;

export function registerDriveRoutes(route, { db, HttpError, s3, bucket, now, newId, collab, siteUrl, sendEmail }) {
  const { get, put, del, queryAll } = db;
  const bad = (message) => new HttpError(400, message);
  const tryClean = (fn) => {
    try {
      return fn();
    } catch (error) {
      throw bad(error.message);
    }
  };
  const byGsi = (pk) => queryAll({ IndexName: 'GSI1', KeyConditionExpression: 'GSI1PK = :pk', ExpressionAttributeValues: { ':pk': pk } });
  const strip = ({ PK, SK, GSI1PK, GSI1SK, ...rest }) => rest;
  const signed = (key, download) =>
    getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key: key, ...(download ? { ResponseContentDisposition: `attachment; filename="${download.replace(/["\\]/g, '')}"` } : {}) }), { expiresIn: 3600 });

  // ---------------------------------------------------------------- Drive

  const ownedBy = async (email) => (await byGsi(`DRIVEUSER#${email}`)).filter((r) => r.SK === 'META');

  // An item with its folder chain, and what the caller may do with it.
  async function openItem(me, id, need = 'view') {
    const item = ITEM_ID_RE.test(String(id)) ? await get(`DRIVE#${id}`, 'META') : null;
    if (!item || item.pending) throw new HttpError(404, 'Not found.');
    const cache = new Map([[item.id, item]]);
    let parentId = item.parent;
    for (let i = 0; parentId && i < 40 && !cache.has(parentId); i += 1) {
      const parent = await get(`DRIVE#${parentId}`, 'META');
      if (!parent) break;
      cache.set(parent.id, parent);
      parentId = parent.parent;
    }
    const byId = (x) => cache.get(x) || null;
    const access = accessOf(item, me.email, byId);
    if (!access) throw new HttpError(404, 'Not found.');
    if (need === 'edit' && !canEdit(access)) throw new HttpError(403, 'You can view this but not change it.');
    if (need === 'owner' && access !== 'owner') throw new HttpError(403, 'Only the owner can do that.');
    return { item, access, chain: ancestors(item, byId) };
  }

  const itemOut = (it, access, me) => ({
    id: it.id,
    kind: it.kind,
    name: it.name,
    parent: it.parent || null,
    type: it.type || null,
    fileKind: it.kind === 'file' ? fileKind(it.type, it.name) : 'folder',
    size: it.size || 0,
    owner: it.owner,
    ownerName: it.owner === me.email ? 'me' : it.ownerName || it.owner,
    starred: it.owner === me.email ? Boolean(it.starred) : false,
    shared: Boolean(it.shares?.length || it.linkToken),
    shares: access === 'owner' ? it.shares || [] : undefined,
    link: access === 'owner' && it.linkToken ? `${siteUrl}/public/drive/${it.linkToken}` : null,
    access,
    trashedAt: it.trashedAt || null,
    createdAt: it.createdAt,
    updatedAt: it.updatedAt,
    updatedBy: it.updatedBy || it.owner,
  });

  const itemRow = (it) => ({ ...it, PK: `DRIVE#${it.id}`, SK: 'META', GSI1PK: `DRIVEUSER#${it.owner}`, GSI1SK: it.id });

  // A new item goes into `parentId` (which the caller can edit); it belongs to that folder's owner.
  async function placeIn(me, parentId) {
    if (!parentId) return { owner: me.email, ownerName: me.name || '', parent: null };
    const { item: folder } = await openItem(me, parentId, 'edit');
    if (folder.kind !== 'folder' || folder.trashedAt) throw bad('Pick a folder.');
    return { owner: folder.owner, ownerName: folder.ownerName || '', parent: folder.id };
  }

  async function purge(items) {
    for (const it of items) {
      if (it.key) await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: it.key })).catch(() => {});
      for (const s of it.shares || []) await del(`DRIVE#${it.id}`, `SHARE#${s.email}`);
      if (it.linkToken) await del(`DRIVELINK#${it.linkToken}`, 'META');
      await del(`DRIVE#${it.id}`, 'META');
    }
  }

  route('GET', '/drive', async (me, _p, _b, query) => {
    const view = query.get('view') || 'mine';
    const folderId = query.get('folder');
    const q = String(query.get('q') || '').trim().toLowerCase();
    const mine = await ownedBy(me.email);
    const used = usedBytes(mine);
    const live = (list) => list.filter((it) => !it.trashedAt && !it.pending);
    let items;
    let folder = null;
    let crumbs = [];
    if (folderId) {
      const opened = await openItem(me, folderId);
      if (opened.item.kind !== 'folder') throw bad('That’s a file, not a folder.');
      folder = itemOut(opened.item, opened.access, me);
      // Someone a folder was shared with sees the path from that folder down.
      const from = opened.access === 'owner' ? 0 : opened.chain.findIndex((c) => c.shares?.some((s) => s.email === me.email));
      crumbs = (from === -1 ? [] : opened.chain.slice(from)).map((c) => ({ id: c.id, name: c.name }));
      const siblings = opened.item.owner === me.email ? mine : await ownedBy(opened.item.owner);
      items = live(siblings).filter((it) => it.parent === folderId).map((it) => itemOut(it, opened.access, me));
    } else if (view === 'shared') {
      const rows = await byGsi(`DRIVESHARE#${me.email}`);
      items = [];
      for (const r of rows) {
        const it = await get(`DRIVE#${r.GSI1SK}`, 'META');
        const share = it?.shares?.find((s) => s.email === me.email);
        if (it && share && !it.trashedAt) items.push(itemOut(it, share.role, me));
      }
    } else if (view === 'trash') {
      // Trash empties itself after 30 days.
      const old = mine.filter((it) => it.trashedAt && Date.now() - Date.parse(it.trashedAt) > TRASH_DAYS * 864e5);
      if (old.length) await purge(old);
      const trashed = mine.filter((it) => it.trashedAt && !old.includes(it));
      items = trashed.filter((it) => !it.trashedWith || it.trashedWith === it.id).map((it) => itemOut(it, 'owner', me));
    } else if (view === 'starred') {
      items = live(mine).filter((it) => it.starred).map((it) => itemOut(it, 'owner', me));
    } else if (view === 'recent') {
      items = live(mine).filter((it) => it.kind === 'file').sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0, 60).map((it) => itemOut(it, 'owner', me));
    } else {
      items = live(mine).filter((it) => (q ? it.name.toLowerCase().includes(q) : !it.parent)).map((it) => itemOut(it, 'owner', me));
    }
    if (q && (folderId || view !== 'mine')) items = items.filter((it) => it.name.toLowerCase().includes(q));
    items.sort((a, b) => (a.kind === b.kind ? (view === 'recent' ? 0 : a.name.localeCompare(b.name, undefined, { numeric: true })) : a.kind === 'folder' ? -1 : 1));
    return { items, folder, crumbs, used, quota: DRIVE_QUOTA_BYTES };
  });

  route('POST', '/drive/folders', async (me, _p, body) => {
    const name = tryClean(() => cleanName(body.name, 'folder name'));
    const place = await placeIn(me, body.parent || null);
    const at = now();
    const folder = { id: newId(), kind: 'folder', name, ...place, createdAt: at, updatedAt: at, updatedBy: me.email, shares: [] };
    await put(itemRow(folder));
    return [201, { item: itemOut(folder, place.owner === me.email ? 'owner' : 'editor', me) }];
  });

  route('POST', '/drive/uploads', async (me, _p, body) => {
    const name = safeFilename(tryClean(() => cleanName(body.name, 'file name')));
    const size = Number(body.size);
    if (!Number.isFinite(size) || size <= 0) throw bad('That file is empty.');
    if (size > FILE_BYTES_MAX) throw bad('Files can be up to 2 GB.');
    const place = await placeIn(me, body.parent || null);
    const owned = place.owner === me.email ? await ownedBy(me.email) : await ownedBy(place.owner);
    if (usedBytes(owned) + size > DRIVE_QUOTA_BYTES) throw bad(place.owner === me.email ? 'Your Drive is full. Empty Trash or delete some files.' : 'The owner’s Drive is full.');
    const type = /^[\w.+-]+\/[\w.+-]+$/.test(String(body.type)) ? String(body.type) : 'application/octet-stream';
    const id = newId();
    const key = `drive/${id}/${name}`;
    const at = now();
    await put(itemRow({ id, kind: 'file', name, ...place, key, type, size, pending: true, createdAt: at, updatedAt: at, updatedBy: me.email, shares: [], expiresAt: Math.floor(Date.now() / 1000) + 86400 }));
    const url = await getSignedUrl(s3, new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: type }), { expiresIn: 3600 });
    return { id, url, type };
  });

  route('POST', '/drive/{id}/done', async (me, { id }) => {
    const item = ITEM_ID_RE.test(id) ? await get(`DRIVE#${id}`, 'META') : null;
    if (!item?.pending || item.updatedBy !== me.email) throw new HttpError(404, 'Upload not found.');
    let size;
    try {
      size = (await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: item.key }))).ContentLength;
    } catch {
      throw bad('The file didn’t finish uploading. Try again.');
    }
    const { pending, expiresAt, ...done } = item;
    const next = { ...done, size, updatedAt: now() };
    await put(next);
    return { item: itemOut(next, item.owner === me.email ? 'owner' : 'editor', me) };
  });

  route('PATCH', '/drive/{id}', async (me, { id }, body) => {
    const { item, access } = await openItem(me, id, 'edit');
    let next = { ...item };
    if ('name' in body) next.name = item.kind === 'file' ? safeFilename(tryClean(() => cleanName(body.name))) : tryClean(() => cleanName(body.name, 'folder name'));
    if ('starred' in body) {
      if (access !== 'owner') throw new HttpError(403, 'Star your own files, or add this to your Drive first.');
      next.starred = Boolean(body.starred);
    }
    if ('parent' in body && (body.parent || null) !== (item.parent || null)) {
      const target = body.parent ? (await openItem(me, body.parent, 'edit')).item : null;
      if (target && target.owner !== item.owner) throw bad('Move it within the same owner’s Drive.');
      if (!target && access !== 'owner') throw bad('Only the owner can move it to the top of their Drive.');
      const cache = new Map();
      for (let p = target; p; p = p.parent ? cache.get(p.parent) || (await get(`DRIVE#${p.parent}`, 'META')) : null) cache.set(p.id, p);
      if (!canMoveInto(item, target, (x) => cache.get(x) || null)) throw bad('A folder can’t go inside itself.');
      next.parent = target?.id || null;
    }
    next = { ...next, updatedAt: now(), updatedBy: me.email };
    await put(itemRow(next));
    return { item: itemOut(next, access, me) };
  });

  route('DELETE', '/drive/trash', async (me) => {
    const trashed = (await ownedBy(me.email)).filter((it) => it.trashedAt);
    await purge(trashed);
    return { deleted: trashed.length };
  });

  route('DELETE', '/drive/{id}', async (me, { id }, _b, query) => {
    const { item } = await openItem(me, id, 'owner');
    const inside = item.kind === 'folder' ? descendants(item.id, await ownedBy(item.owner)) : [];
    if (query.get('forever') === '1') {
      await purge([item, ...inside]);
      return { deleted: true };
    }
    const at = now();
    for (const it of [item, ...inside.filter((x) => !x.trashedAt)]) await put(itemRow({ ...it, trashedAt: at, trashedWith: item.id }));
    return { trashed: true };
  });

  route('POST', '/drive/{id}/restore', async (me, { id }) => {
    const item = ITEM_ID_RE.test(id) ? await get(`DRIVE#${id}`, 'META') : null;
    if (!item || item.owner !== me.email) throw new HttpError(404, 'Not found.');
    const all = await ownedBy(me.email);
    const parentGone = item.parent && !all.some((x) => x.id === item.parent && !x.trashedAt);
    for (const it of all.filter((x) => x.trashedWith === item.id)) {
      const { trashedAt, trashedWith, ...rest } = it;
      await put(itemRow(it.id === item.id && parentGone ? { ...rest, parent: null } : rest));
    }
    return { restored: true };
  });

  route('GET', '/drive/{id}/url', async (me, { id }) => {
    const { item } = await openItem(me, id);
    if (item.kind !== 'file') throw bad('Folders can’t be downloaded yet.');
    return { url: await signed(item.key), download: await signed(item.key, item.name) };
  });

  route('POST', '/drive/{id}/share', async (me, { id }, body) => {
    const { item } = await openItem(me, id, 'owner');
    const email = tryClean(() => cleanEmail(body.email));
    if (email === me.email) throw bad('That’s you.');
    const fresh = !(item.shares || []).some((s) => s.email === email);
    const next = { ...item, shares: tryClean(() => upsertShare(item.shares, email, body.role)), updatedAt: now() };
    await put(itemRow(next));
    await put({ PK: `DRIVE#${item.id}`, SK: `SHARE#${email}`, GSI1PK: `DRIVESHARE#${email}`, GSI1SK: item.id, email });
    if (fresh && body.notify !== false) await shareEmail(me, email, item.name, item.kind === 'folder' ? 'folder' : 'file', `${siteUrl}/app/#/drive?shared=1`, cleanRole(body.role), body.message);
    return { shares: next.shares };
  });

  route('DELETE', '/drive/{id}/share/{email}', async (me, { id, email }) => {
    const { item } = await openItem(me, id, 'owner');
    const who = String(email).toLowerCase();
    const next = { ...item, shares: (item.shares || []).filter((s) => s.email !== who) };
    await put(itemRow(next));
    await del(`DRIVE#${item.id}`, `SHARE#${who}`);
    return { shares: next.shares };
  });

  route('POST', '/drive/{id}/link', async (me, { id }, body) => {
    const { item } = await openItem(me, id, 'owner');
    if (item.kind !== 'file') throw bad('Links work for files. Share a folder with people instead.');
    let next = item;
    if (body.on === false) {
      if (item.linkToken) await del(`DRIVELINK#${item.linkToken}`, 'META');
      const { linkToken, ...rest } = item;
      next = rest;
    } else if (!item.linkToken) {
      const token = randomBytes(18).toString('base64url');
      await put({ PK: `DRIVELINK#${token}`, SK: 'META', id: item.id });
      next = { ...item, linkToken: token };
    }
    await put(itemRow(next));
    return { link: next.linkToken ? `${siteUrl}/public/drive/${next.linkToken}` : null };
  });

  // The public link: a redirect to a short-lived download of the file.
  async function publicFile(token) {
    const link = LINK_RE.test(String(token)) ? await get(`DRIVELINK#${token}`, 'META') : null;
    const item = link && (await get(`DRIVE#${link.id}`, 'META'));
    if (!item || item.linkToken !== token || item.trashedAt) return { statusCode: 404, headers: { 'content-type': 'text/html; charset=utf-8' }, body: '<!doctype html><meta charset="utf-8"><title>Not found</title><p style="font:16px system-ui;margin:40px">This link was turned off or the file was deleted.</p>' };
    const inline = /^(image|video|audio)\/|^application\/pdf$|^text\/plain$/.test(item.type || '');
    return { statusCode: 302, headers: { location: await signed(item.key, inline ? null : item.name), 'cache-control': 'no-store' }, body: '' };
  }

  // Into a Lyr Chat chat: the file itself (up to 25 MB), otherwise a link to it.
  async function sendFileTo(me, item, conv, text = '') {
    if (item.kind === 'folder') throw bad('Send files one at a time, or share the folder with people.');
    if (item.size <= CHAT_FILE_MAX) return collab.postInto(me, conv, { body: text, files: [item] });
    let token = item.linkToken;
    if (!token) {
      if (item.owner !== me.email) throw bad('That file is too big to send. Ask its owner for a link.');
      token = randomBytes(18).toString('base64url');
      await put({ PK: `DRIVELINK#${token}`, SK: 'META', id: item.id });
      await put(itemRow({ ...item, linkToken: token }));
    }
    return collab.postInto(me, conv, { body: `${text ? `${text}\n` : ''}📁 ${item.name}: ${siteUrl}/public/drive/${token}` });
  }

  route('POST', '/drive/{id}/send', async (me, { id }, body) => {
    const { item } = await openItem(me, id);
    return sendFileTo(me, item, String(body.conv || ''), String(body.text || '').slice(0, 2000));
  });

  route('POST', '/drive/from-chat', async (me, _p, body) => {
    const a = await collab.attachmentOf(me, String(body.conv || ''), body.id, body.at, body.index);
    const place = await placeIn(me, body.parent || null);
    const owned = await ownedBy(place.owner);
    if (usedBytes(owned) + a.size > DRIVE_QUOTA_BYTES) throw bad('Your Drive is full.');
    const id = newId();
    const name = safeFilename(a.name);
    const key = `drive/${id}/${name}`;
    await s3.send(new CopyObjectCommand({ Bucket: bucket, Key: key, CopySource: `${bucket}/${a.key.split('/').map(encodeURIComponent).join('/')}` }));
    const at = now();
    const item = { id, kind: 'file', name, ...place, key, type: a.type, size: a.size, createdAt: at, updatedAt: at, updatedBy: me.email, shares: [] };
    await put(itemRow(item));
    return [201, { item: itemOut(item, 'owner', me) }];
  });

  route('GET', '/drive/chats', async (me) => ({ chats: await collab.chatTargets(me) }));

  async function shareEmail(me, to, name, what, url, role, message) {
    if (!sendEmail) return;
    const who = me.name || me.email;
    const note = String(message || '').trim().slice(0, 500);
    const esc = (v) => String(v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
    const text = `${who} shared a ${what} with you on Lyrsoft (${role === 'editor' ? 'you can edit' : 'you can view'}):\n\n${name}\n${note ? `\n“${note}”\n` : ''}\nOpen it: ${url}\n`;
    const html = `<div style="font:15px/1.5 system-ui,sans-serif;color:#1f2433"><p><b>${esc(who)}</b> shared a ${what} with you on Lyrsoft.</p><p style="font-size:17px"><b>${esc(name)}</b></p>${note ? `<blockquote style="margin:0 0 16px;padding:8px 12px;border-left:3px solid #6c5ce7;color:#555">${esc(note)}</blockquote>` : ''}<p><a href="${esc(url)}" style="display:inline-block;background:#6c5ce7;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">Open</a></p><p style="color:#888;font-size:13px">${role === 'editor' ? 'You can edit it.' : 'You can view it.'} Sign in to Lyrsoft with ${esc(to)} to open it.</p></div>`;
    await sendEmail(to, { subject: `${who} shared “${name}” with you`, text, html }).catch((error) => console.error('Share email failed', error));
  }

  // ---------------------------------------------------------------- Notes

  const noteRow = (n) => ({ ...n, PK: `NOTE#${n.id}`, SK: 'META', GSI1PK: `NOTEUSER#${n.owner}`, GSI1SK: n.id });
  const noteOut = (n, access) => ({
    id: n.id,
    title: n.title || '',
    body: n.body || '',
    checklist: n.checklist || null,
    color: n.color || 'default',
    labels: n.labels || [],
    pinned: Boolean(n.pinned),
    archived: Boolean(n.archived),
    owner: n.owner,
    ownerName: n.ownerName || '',
    shares: access === 'owner' ? n.shares || [] : undefined,
    shared: Boolean(n.shares?.length),
    access,
    source: n.source || null,
    createdAt: n.createdAt,
    updatedAt: n.updatedAt,
    updatedBy: n.updatedBy || n.owner,
  });

  async function openNote(me, id, need = 'view') {
    const note = ITEM_ID_RE.test(String(id)) ? await get(`NOTE#${id}`, 'META') : null;
    const access = !note ? null : note.owner === me.email ? 'owner' : note.shares?.find((s) => s.email === me.email)?.role || null;
    if (!access) throw new HttpError(404, 'Note not found.');
    if (need === 'edit' && !canEdit(access)) throw new HttpError(403, 'You can view this note but not change it.');
    if (need === 'owner' && access !== 'owner') throw new HttpError(403, 'Only the note’s owner can do that.');
    return { note, access };
  }

  async function createNote(me, fields, source = null) {
    const clean = tryClean(() => cleanNote(fields));
    const at = now();
    const note = { title: '', body: '', color: 'default', labels: [], ...clean, id: newId(), owner: me.email, ownerName: me.name || '', shares: [], createdAt: at, updatedAt: at, updatedBy: me.email, ...(source ? { source } : {}) };
    await put(noteRow(note));
    return note;
  }

  route('GET', '/notes', async (me) => {
    const own = (await byGsi(`NOTEUSER#${me.email}`)).filter((r) => r.SK === 'META').map((n) => noteOut(n, 'owner'));
    const shared = [];
    for (const r of await byGsi(`NOTESHARE#${me.email}`)) {
      const n = await get(`NOTE#${r.GSI1SK}`, 'META');
      const share = n?.shares?.find((s) => s.email === me.email);
      if (share) shared.push(noteOut(n, share.role));
    }
    return { notes: [...own, ...shared].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))) };
  });

  route('POST', '/notes', async (me, _p, body) => [201, { note: noteOut(await createNote(me, body), 'owner') }]);

  route('PATCH', '/notes/{id}', async (me, { id }, body) => {
    const { note, access } = await openNote(me, id, 'edit');
    const next = { ...tryClean(() => cleanNote(body, note)), updatedAt: now(), updatedBy: me.email };
    await put(noteRow(next));
    return { note: noteOut(next, access) };
  });

  route('DELETE', '/notes/{id}', async (me, { id }) => {
    const { note } = await openNote(me, id, 'owner');
    for (const s of note.shares || []) await del(`NOTE#${note.id}`, `SHARE#${s.email}`);
    await del(`NOTE#${note.id}`, 'META');
    return { deleted: true };
  });

  route('POST', '/notes/{id}/share', async (me, { id }, body) => {
    const { note } = await openNote(me, id, 'owner');
    const email = tryClean(() => cleanEmail(body.email));
    if (email === me.email) throw bad('That’s you.');
    const fresh = !(note.shares || []).some((s) => s.email === email);
    const next = { ...note, shares: tryClean(() => upsertShare(note.shares, email, body.role)) };
    await put(noteRow(next));
    await put({ PK: `NOTE#${note.id}`, SK: `SHARE#${email}`, GSI1PK: `NOTESHARE#${email}`, GSI1SK: note.id, email });
    if (fresh && body.notify !== false) await shareEmail(me, email, note.title || 'Untitled note', 'note', `${siteUrl}/app/#/notes`, cleanRole(body.role), body.message);
    return { shares: next.shares };
  });

  route('DELETE', '/notes/{id}/share/{email}', async (me, { id, email }) => {
    const { note, access } = await openNote(me, id);
    const who = String(email).toLowerCase();
    // People can take themselves off a note shared with them.
    if (access !== 'owner' && who !== me.email) throw new HttpError(403, 'Only the note’s owner can do that.');
    const next = { ...note, shares: (note.shares || []).filter((s) => s.email !== who) };
    await put(noteRow(next));
    await del(`NOTE#${note.id}`, `SHARE#${who}`);
    return { shares: next.shares };
  });

  route('POST', '/notes/{id}/send', async (me, { id }, body) => {
    const { note } = await openNote(me, id);
    const text = noteText(note);
    if (!text) throw bad('This note is empty.');
    return collab.postInto(me, String(body.conv || ''), { body: `📝 ${text}`.slice(0, 4000) });
  });

  return { publicFile, createNote, openItem, openNote, noteText, sendFileTo, signed };
}
