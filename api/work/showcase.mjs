// Showcase on lyrsoft.com: partner companies and portfolio work, by Lyrsoft or by clients on the Lyr platforms.
// The website draws whatever is live, so new entries appear without a deploy.
//   GET    /public/showcase            { partners, portfolio } live entries, in order
//   POST   /showcase/submit            { title, url, description, imageUrl?, client?, platforms[] } a client's own work,
//                                      waits for review (status 'pending'); 5 a day per person
//   GET    /admin/showcase             everything, pending first (Lyrsoft staff)
//   POST   /admin/showcase             { type, ... } add (staff); PATCH|DELETE /admin/showcase/{id}
// Rows: SHOWCASE / ITEM#<id>.
import { ValidationError } from './model.mjs';

export const TYPES = ['partner', 'portfolio'];
export const STATUSES = ['live', 'pending', 'hidden'];
export const PLATFORMS = ['Lyrsoft', 'Lyrcloud', 'Lyrpay', 'Lyr Chat'];
export const SUBMISSIONS_PER_DAY = 5;

const text = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const fail = (message) => {
  throw new ValidationError(message);
};
const link = (value, label, required = false) => {
  const url = text(value, 500);
  if (!url) {
    if (required) fail(`Add the ${label} (an https:// link).`);
    return '';
  }
  if (!/^https:\/\/[^\s"'<>]+$/i.test(url)) fail(`The ${label} must be an https:// link.`);
  return url;
};

// One entry as staff or a client sends it. Clients can only send portfolio work, which always starts pending.
export function cleanShowcase(input, { staff = false } = {}) {
  if (!input || typeof input !== 'object') fail('Send an entry.');
  const type = staff && TYPES.includes(input.type) ? input.type : 'portfolio';
  const title = text(input.title ?? input.name, 100);
  if (!title) fail(type === 'partner' ? 'Add the company name.' : 'Add a title for the work.');
  const entry = {
    type,
    title,
    url: link(input.url, 'website', type === 'partner' || !staff),
    imageUrl: link(input.imageUrl, 'image or logo'),
    description: text(input.description, 400),
    client: text(input.client, 100),
    builtBy: staff && input.builtBy === 'lyrsoft' ? 'lyrsoft' : 'client',
    platforms: [...new Set((Array.isArray(input.platforms) ? input.platforms : []).filter((p) => PLATFORMS.includes(p)))],
    status: staff && STATUSES.includes(input.status) ? input.status : 'pending',
    order: Number.isFinite(Number(input.order)) ? Math.max(0, Math.min(9999, Math.round(Number(input.order)))) : 100,
  };
  if (type === 'portfolio' && entry.description.length < 10) fail('Describe the work in a sentence or two.');
  return entry;
}

const publicEntry = ({ PK, SK, submittedBy, reviewedBy, ...rest }) => rest;
const sorted = (rows) => rows.sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || String(b.createdAt).localeCompare(String(a.createdAt)));

export function registerShowcaseRoutes(route, { db, HttpError, now, newId, isStaff, countUse }) {
  const { get, put, del, queryAll } = db;
  const all = async () => (await queryAll({ KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)', ExpressionAttributeValues: { ':pk': 'SHOWCASE', ':sk': 'ITEM#' } }));
  const staffOnly = (me) => {
    if (!isStaff(me.globalRole)) throw new HttpError(403, 'Only Lyrsoft staff manage the showcase.');
  };

  async function publicShowcase() {
    const live = sorted((await all()).filter((row) => row.status === 'live')).map(publicEntry);
    return { partners: live.filter((row) => row.type === 'partner'), portfolio: live.filter((row) => row.type === 'portfolio') };
  }

  route('POST', '/showcase/submit', async (me, _p, body) => {
    if ((await countUse(`showcase#${me.email}`, 'day')) > SUBMISSIONS_PER_DAY) throw new HttpError(429, 'That’s enough submissions for today.');
    const id = newId();
    const at = now();
    const entry = { id, ...cleanShowcase(body), submittedBy: me.email, createdAt: at, updatedAt: at };
    await put({ PK: 'SHOWCASE', SK: `ITEM#${id}`, ...entry });
    return [201, { entry: publicEntry(entry) }];
  });

  route('GET', '/admin/showcase', async (me) => {
    staffOnly(me);
    const rows = await all();
    return { entries: [...rows.filter((r) => r.status === 'pending'), ...sorted(rows.filter((r) => r.status !== 'pending'))].map(({ PK, SK, ...rest }) => rest) };
  });

  route('POST', '/admin/showcase', async (me, _p, body) => {
    staffOnly(me);
    const id = newId();
    const at = now();
    const entry = { id, ...cleanShowcase({ status: 'live', ...body }, { staff: true }), createdAt: at, updatedAt: at, reviewedBy: me.email };
    await put({ PK: 'SHOWCASE', SK: `ITEM#${id}`, ...entry });
    return [201, { entry }];
  });

  route('PATCH', '/admin/showcase/{id}', async (me, { id }, body) => {
    staffOnly(me);
    const row = await get('SHOWCASE', `ITEM#${id}`);
    if (!row) throw new HttpError(404, 'Entry not found.');
    const { PK, SK, ...current } = row;
    const next = { ...current, ...cleanShowcase({ ...current, ...body }, { staff: true }), updatedAt: now(), reviewedBy: me.email };
    await put({ PK, SK, ...next });
    return { entry: next };
  });

  route('DELETE', '/admin/showcase/{id}', async (me, { id }) => {
    staffOnly(me);
    await del('SHOWCASE', `ITEM#${id}`);
    return { ok: true };
  });

  return { publicShowcase };
}
