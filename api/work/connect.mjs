// Connections: share from Lyrsoft to Slack, Microsoft Teams, Discord and Google Chat, and receive from
// them into Lyr Chat or Lyr Notes (rules in connect-model.mjs). Mounted on the work API (index.mjs).
//   GET    /connections                       my connections (webhook URLs masked) and the services
//   POST   /connections                       { service, name, url?, inbound?, target? }
//   PATCH  /connections/{id}                  { name?, url?, inbound?, target? }
//   DELETE /connections/{id}
//   POST   /connections/{id}/send             { text, link?, from: { chat: { conv, id, at } } | { note } | { drive } }
//   POST   /connections/{id}/test             send a hello
//   POST   /public/hook/{token}               (no sign-in) a message from the other app, into the connection's target
// Keys: CONN#<email> C#<id> = connection;  CONNHOOK#<token> META = { owner, id }
import { randomBytes } from 'node:crypto';
import { CONNECTIONS_MAX, cleanTarget, cleanWebhookUrl, INBOUND_PER_HOUR, maskUrl, outboundPayload, parseInbound, SERVICES, TOKEN_RE } from './connect-model.mjs';

export function registerConnectRoutes(route, { db, HttpError, now, newId, collab, drive, siteUrl, publicBase, countUse, profileByEmail }) {
  const { get, put, del, queryAll } = db;
  const bad = (message) => new HttpError(400, message);
  const tryClean = (fn) => {
    try {
      return fn();
    } catch (error) {
      throw bad(error.message);
    }
  };
  const hookUrl = (token) => `${(publicBase || siteUrl).replace(/\/$/, '')}/public/hook/${token}`;

  const out = (c) => ({
    id: c.id,
    service: c.service,
    serviceName: SERVICES[c.service]?.name || c.service,
    name: c.name,
    url: maskUrl(c.url),
    canSend: Boolean(c.url),
    inbound: c.token ? hookUrl(c.token) : null,
    target: c.target || null,
    lastSentAt: c.lastSentAt || null,
    lastReceivedAt: c.lastReceivedAt || null,
    createdAt: c.createdAt,
  });

  async function openConnection(me, id) {
    const c = /^[\w-]{6,40}$/.test(String(id)) ? await get(`CONN#${me.email}`, `C#${id}`) : null;
    if (!c) throw new HttpError(404, 'Connection not found.');
    return c;
  }

  async function checkTarget(me, target) {
    if (target?.type === 'chat') {
      const chats = await collab.chatTargets(me);
      if (!chats.some((c) => c.id === target.conv)) throw bad('Pick a chat you can send messages in.');
    }
    return target;
  }

  route('GET', '/connections', async (me) => {
    const rows = await queryAll({ KeyConditionExpression: 'PK = :pk', ExpressionAttributeValues: { ':pk': `CONN#${me.email}` } });
    return { connections: rows.map(out).sort((a, b) => a.name.localeCompare(b.name)), services: SERVICES };
  });

  route('POST', '/connections', async (me, _p, body) => {
    const service = String(body.service || '');
    if (!SERVICES[service]) throw bad('Pick Slack, Microsoft Teams, Discord, Google Chat or another app.');
    const rows = await queryAll({ KeyConditionExpression: 'PK = :pk', ExpressionAttributeValues: { ':pk': `CONN#${me.email}` } });
    if (rows.length >= CONNECTIONS_MAX) throw bad(`You can have up to ${CONNECTIONS_MAX} connections.`);
    const url = body.url || service !== 'webhook' ? tryClean(() => cleanWebhookUrl(service, body.url)) : null;
    const inbound = service === 'webhook' || Boolean(body.inbound);
    const target = inbound ? await checkTarget(me, cleanTarget(body.target) || { type: 'notes' }) : null;
    const c = {
      PK: `CONN#${me.email}`,
      id: newId(), owner: me.email, service,
      name: String(body.name || SERVICES[service].name).trim().slice(0, 80) || SERVICES[service].name,
      url, target, createdAt: now(),
    };
    c.SK = `C#${c.id}`;
    if (inbound) {
      c.token = randomBytes(24).toString('base64url');
      await put({ PK: `CONNHOOK#${c.token}`, SK: 'META', owner: me.email, id: c.id });
    }
    await put(c);
    return [201, { connection: out(c) }];
  });

  route('PATCH', '/connections/{id}', async (me, { id }, body) => {
    let c = await openConnection(me, id);
    if ('name' in body) c = { ...c, name: String(body.name || '').trim().slice(0, 80) || c.name };
    if ('url' in body) c = { ...c, url: tryClean(() => cleanWebhookUrl(c.service, body.url)) };
    if ('target' in body) c = { ...c, target: await checkTarget(me, cleanTarget(body.target) || { type: 'notes' }) };
    if ('inbound' in body) {
      if (body.inbound && (!c.token || body.reset)) {
        if (c.token) await del(`CONNHOOK#${c.token}`, 'META');
        c = { ...c, token: randomBytes(24).toString('base64url'), target: c.target || { type: 'notes' } };
        await put({ PK: `CONNHOOK#${c.token}`, SK: 'META', owner: me.email, id: c.id });
      } else if (!body.inbound && c.token) {
        await del(`CONNHOOK#${c.token}`, 'META');
        const { token, ...rest } = c;
        c = rest;
      }
    }
    await put(c);
    return { connection: out(c) };
  });

  route('DELETE', '/connections/{id}', async (me, { id }) => {
    const c = await openConnection(me, id);
    if (c.token) await del(`CONNHOOK#${c.token}`, 'META');
    await del(`CONN#${me.email}`, `C#${c.id}`);
    return { deleted: true };
  });

  async function deliver(c, payload) {
    if (!c.url) throw bad('This connection only receives. Add a webhook URL to send.');
    let res;
    try {
      res = await fetch(c.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), redirect: 'manual', signal: AbortSignal.timeout(8000) });
    } catch {
      throw new HttpError(502, `Couldn’t reach ${SERVICES[c.service].name}. Try again.`);
    }
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 120);
      throw new HttpError(502, `${SERVICES[c.service].name} refused it (${res.status}${detail ? `: ${detail}` : ''}). Check the webhook URL.`);
    }
  }

  route('POST', '/connections/{id}/test', async (me, { id }) => {
    const c = await openConnection(me, id);
    await deliver(c, outboundPayload(c.service, { text: `👋 Lyrsoft is connected. ${me.name || me.email} can now share messages, notes and files here.` }));
    await put({ ...c, lastSentAt: now() });
    return { sent: true };
  });

  // Share something from Lyrsoft: typed text, a chat message, a note or a Drive file (as a public link).
  route('POST', '/connections/{id}/send', async (me, { id }, body) => {
    const c = await openConnection(me, id);
    if ((await countUse(`conn-send#${me.userId}`, 'hour')) > 200) throw new HttpError(429, 'That’s a lot of shares this hour. Try again later.');
    let text = String(body.text || '').trim();
    let link = null;
    const from = body.from || {};
    if (from.note) {
      const { note } = await drive.openNote(me, from.note);
      text = [text, drive.noteText(note)].filter(Boolean).join('\n\n');
    } else if (from.drive) {
      const { item, access } = await drive.openItem(me, from.drive);
      if (item.kind !== 'file') throw bad('Share files one at a time.');
      let token = item.linkToken;
      if (!token) {
        if (access !== 'owner') throw bad('Only the owner can make a link for this file.');
        token = randomBytes(18).toString('base64url');
        await put({ PK: `DRIVELINK#${token}`, SK: 'META', id: item.id });
        await put({ ...item, PK: `DRIVE#${item.id}`, SK: 'META', GSI1PK: `DRIVEUSER#${item.owner}`, GSI1SK: item.id, linkToken: token });
      }
      link = { title: `📁 ${item.name}`, url: `${siteUrl}/public/drive/${token}` };
    } else if (from.chat) {
      const message = await collab.messageFor(me, from.chat.conv, from.chat.id, from.chat.at);
      text = [text, message.authorName ? `${message.authorName}: ${message.body}` : message.body].filter(Boolean).join('\n\n');
      for (const f of message.files) text += `\n📎 ${f.name}`;
    }
    if (!text && !link) throw bad('Write something to share.');
    await deliver(c, outboundPayload(c.service, { text, from: me.name || me.email, link }));
    await put({ ...c, lastSentAt: now() });
    return { sent: true };
  });

  // ---------------------------------------------------------------- incoming (no sign-in: the URL is the secret)

  async function publicHook(token, body) {
    const hook = TOKEN_RE.test(String(token)) ? await get(`CONNHOOK#${token}`, 'META') : null;
    const c = hook && (await get(`CONN#${hook.owner}`, `C#${hook.id}`));
    if (!c || c.token !== token) throw new HttpError(404, 'Unknown hook.');
    const msg = parseInbound(body);
    if (msg.challenge) return { challenge: msg.challenge };
    if (!msg.text) return { ok: true, ignored: true };
    if ((await countUse(`hook#${token}`, 'hour')) > INBOUND_PER_HOUR) throw new HttpError(429, 'Too many messages this hour.');
    const owner = await profileByEmail(c.owner);
    if (!owner) throw new HttpError(404, 'Unknown hook.');
    const me = { email: owner.email, name: owner.name || '', userId: owner.userId, globalRole: owner.disabled ? 'none' : 'user' };
    const source = msg.source || (c.service === 'webhook' ? c.name : SERVICES[c.service]?.name) || 'webhook';
    const via = msg.from && msg.from !== source ? `${source} (${msg.from})` : source;
    const target = c.target || { type: 'notes' };
    if (target.type === 'chat') await collab.postInto(me, target.conv, { body: msg.text, via });
    else await drive.createNote(me, { title: `From ${via}`, body: msg.text, labels: [source] }, source);
    await put({ ...c, lastReceivedAt: now() });
    const where = target.type === 'chat' ? 'Lyr Chat' : 'Lyr Notes';
    return msg.reply ? { response_type: 'ephemeral', text: `✅ Sent to ${where}.` } : { ok: true, text: `Sent to ${where}.` };
  }

  return { publicHook };
}
