// Lyr Drive and Lyr Notes: the rules behind files, folders, notes and sharing. Pure functions, used by
// drive.mjs and tested in drive.test.mjs.
//
// A Drive item is a file or a folder owned by one person, kept in a folder (parent) or at the top.
// Owners share items with people by email as viewers or editors, and can turn on a link anyone can
// open. Sharing a folder shares what's in it. Deleting moves to Trash, which empties after 30 days.
// A note is text (or a checklist) with a colour, labels and pinning, shared the same way.

export const DRIVE_QUOTA_BYTES = 15 * 1024 ** 3; // per person
export const FILE_BYTES_MAX = 2 * 1024 ** 3; // one upload (S3 presigned PUT allows up to 5 GB)
export const NAME_MAX = 200;
export const TRASH_DAYS = 30;
export const SHARES_MAX = 50;
export const NOTE_TITLE_MAX = 200;
export const NOTE_BODY_MAX = 50_000;
export const NOTE_COLORS = ['default', 'yellow', 'green', 'blue', 'purple', 'pink', 'orange', 'gray'];
export const ROLES = ['viewer', 'editor'];
export const ITEM_ID_RE = /^[\w-]{6,40}$/;
const EMAIL_RE = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;

export function cleanName(value, what = 'name') {
  const name = String(value ?? '').replace(/[\u0000-\u001f\\/]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!name || name === '.' || name === '..') throw new Error(`Give it a ${what}.`);
  if (name.length > NAME_MAX) throw new Error(`Keep the ${what} under ${NAME_MAX} characters.`);
  return name;
}

export function cleanEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  if (!EMAIL_RE.test(email)) throw new Error('Enter a valid email address.');
  return email;
}

export const cleanRole = (role) => (ROLES.includes(role) ? role : 'viewer');

// The folder chain from the top down to (not including) an item, to check access and draw breadcrumbs.
export function ancestors(item, byId) {
  const chain = [];
  const seen = new Set();
  let parent = item?.parent ? byId(item.parent) : null;
  while (parent && !seen.has(parent.id)) {
    seen.add(parent.id);
    chain.unshift(parent);
    parent = parent.parent ? byId(parent.parent) : null;
  }
  return chain;
}

// What `email` may do with an item: 'owner' | 'editor' | 'viewer' | null. Shares on a folder count
// for everything in it; the strongest share wins.
export function accessOf(item, email, byId) {
  if (!item) return null;
  if (item.owner === email) return 'owner';
  let best = null;
  for (const node of [...ancestors(item, byId), item]) {
    const share = (node.shares || []).find((s) => s.email === email);
    if (share?.role === 'editor') return 'editor';
    if (share) best = 'viewer';
  }
  return best;
}

export const canEdit = (access) => access === 'owner' || access === 'editor';

// Moving a folder into itself or into one of its own folders isn't allowed.
export function canMoveInto(item, target, byId) {
  if (!target) return true;
  if (target.kind !== 'folder') return false;
  if (target.id === item.id) return false;
  return !ancestors(target, byId).some((a) => a.id === item.id);
}

// Everything inside a folder (for deleting, restoring or sizing it).
export function descendants(folderId, items) {
  const out = [];
  const queue = [folderId];
  while (queue.length) {
    const id = queue.shift();
    for (const it of items) {
      if (it.parent === id) {
        out.push(it);
        if (it.kind === 'folder') queue.push(it.id);
      }
    }
  }
  return out;
}

export const usedBytes = (items) => items.reduce((n, it) => n + (it.kind === 'file' ? Number(it.size) || 0 : 0), 0);

export function upsertShare(shares, email, role) {
  const list = (shares || []).filter((s) => s.email !== email);
  if (list.length >= SHARES_MAX) throw new Error(`Share with up to ${SHARES_MAX} people.`);
  return [...list, { email, role: cleanRole(role) }];
}

// A file's kind for its icon and preview.
export function fileKind(type = '', name = '') {
  const ext = String(name).split('.').pop().toLowerCase();
  if (/^image\//.test(type)) return 'image';
  if (/^video\//.test(type)) return 'video';
  if (/^audio\//.test(type)) return 'audio';
  if (type === 'application/pdf' || ext === 'pdf') return 'pdf';
  if (/sheet|excel|csv/.test(type) || ['xls', 'xlsx', 'csv', 'ods'].includes(ext)) return 'sheet';
  if (/presentation|powerpoint/.test(type) || ['ppt', 'pptx', 'key', 'odp'].includes(ext)) return 'slides';
  if (/word|document|rtf/.test(type) || ['doc', 'docx', 'odt', 'rtf', 'pages'].includes(ext)) return 'doc';
  if (/zip|compressed|tar|rar|7z/.test(type) || ['zip', 'rar', '7z', 'gz', 'tar'].includes(ext)) return 'archive';
  if (/^text\//.test(type) || ['txt', 'md', 'json', 'js', 'html', 'css', 'xml', 'yml', 'yaml'].includes(ext)) return 'text';
  return 'file';
}

// ------------------------------------------------------------------ notes

export function cleanChecklist(list) {
  if (list === undefined || list === null) return null;
  if (!Array.isArray(list)) throw new Error('A checklist is a list.');
  if (list.length > 300) throw new Error('A checklist can have up to 300 items.');
  return list.map((x) => ({ text: String(x?.text || '').slice(0, 500), done: Boolean(x?.done) })).filter((x) => x.text.trim());
}

export function cleanLabels(list) {
  const seen = new Set();
  return (Array.isArray(list) ? list : [])
    .map((l) => String(l || '').replace(/\s+/g, ' ').trim().slice(0, 40))
    .filter((l) => l && !seen.has(l.toLowerCase()) && seen.add(l.toLowerCase()))
    .slice(0, 20);
}

// A note's editable fields from a request body, on top of the current note.
export function cleanNote(body, current = {}) {
  const out = { ...current };
  if ('title' in body) {
    out.title = String(body.title ?? '').trim();
    if (out.title.length > NOTE_TITLE_MAX) throw new Error(`Keep the title under ${NOTE_TITLE_MAX} characters.`);
  }
  if ('body' in body) {
    out.body = String(body.body ?? '').replace(/\r\n/g, '\n');
    if (out.body.length > NOTE_BODY_MAX) throw new Error('That note is too long.');
  }
  if ('checklist' in body) out.checklist = cleanChecklist(body.checklist);
  if ('color' in body) out.color = NOTE_COLORS.includes(body.color) ? body.color : 'default';
  if ('labels' in body) out.labels = cleanLabels(body.labels);
  if ('pinned' in body) out.pinned = Boolean(body.pinned);
  if ('archived' in body) out.archived = Boolean(body.archived);
  if (!String(out.title || '').trim() && !String(out.body || '').trim() && !out.checklist?.length && !current.id) throw new Error('Write something first.');
  return out;
}

// A note as plain text, for sending to a chat, Slack or email.
export function noteText(note) {
  const lines = [];
  if (note.title) lines.push(note.title);
  if (note.body) lines.push(note.body);
  if (note.checklist?.length) lines.push(note.checklist.map((item) => `${item.done ? '☑' : '☐'} ${item.text}`).join('\n'));
  return lines.join('\n\n').trim();
}
