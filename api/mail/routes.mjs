// Lyrsoft Mail routes, mounted on the work API (api/work/index.mjs) so they share its sign-in.
//   GET    /mail/mailboxes                                   mailboxes I can use (+ setup status for the super admin)
//   POST   /mail/mailboxes                                   create (super admin)
//   PATCH  /mail/mailboxes/{address}                         name, members, catch-all (super admin)
//   PATCH  /mail/mailboxes/{address}/profile                 photo, display name, colour, description, signature (members)
//   DELETE /mail/mailboxes/{address}                         stop receiving; history is kept (super admin)
//   GET    /mail/mailboxes/{address}/threads?status=&cursor= conversation list (status=sent: the Sent folder)
//   POST   /mail/mailboxes/{address}/send                    start a new conversation
//   GET    /mail/mailboxes/{address}/threads/{thread}        conversation with messages (marks it read)
//   PATCH  /mail/mailboxes/{address}/threads/{thread}        status (open|closed|spam|trash|restore), assignee, unread
//   DELETE /mail/mailboxes/{address}/threads/{thread}        delete for good (only from Spam or Trash)
//   POST   /mail/mailboxes/{address}/threads/bulk            { ids, action } act on up to 100 conversations
//   POST   /mail/mailboxes/{address}/empty                   { folder: trash|spam } delete the folder for good
//   POST   /mail/mailboxes/{address}/threads/{thread}/reply  reply
//   POST   .../threads/{thread}/forward                      { messageId, to, cc, text, attachments } forward one
//                                                            message as a new conversation
//   GET    .../threads/{thread}/messages/{msg}/attachments/{n}  short-lived download link
//   GET    /mail/links                                       workspaces linked to each domain (super admin)
//   PUT    /mail/links/{domain}                              { workspaces: [wsId] } link workspaces to a domain;
//                                                            their members use its support@ (or catch-all) inbox
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { GetAccountCommand, GetEmailIdentityCommand, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  buildRawEmail,
  canManageMailboxes,
  canUseMailbox,
  cleanEmailList,
  cleanMailLinks,
  cleanMailboxAddress,
  cleanMailboxProfile,
  forwardContent,
  forwardSubject,
  safeFilename,
  isMailStaff,
  linkedAddresses,
  mailDomains,
  sharedMailbox,
  suggestMailLinks,
  newId,
  quoteReply,
  replySubject,
  withSignature,
  PURGEABLE_STATUSES,
  BULK_ACTIONS,
  THREAD_STATUSES,
  threadActionChanges,
} from './model.mjs';

// `links`: { read(), write(links) } the stored domain → workspaces map; `workspaceIdsOf(email)` my
// workspaces; `allWorkspaces()` every workspace ({ id, name }) for the super admin's link picker.
export function registerMailRoutes(route, { store, s3, ses, bucket, HttpError, links = null, workspaceIdsOf = async () => [], allWorkspaces = async () => [] }) {
  const domains = mailDomains();
  // Shared inboxes my workspaces give me (none for staff, who see everything anyway).
  async function linkedFor(me, mailboxes) {
    if (!links || isMailStaff(me.globalRole)) return new Set();
    const map = cleanMailLinks(await links.read(), domains);
    if (!Object.keys(map).length) return new Set();
    return linkedAddresses(map, await workspaceIdsOf(me.email), mailboxes || (await store.listMailboxes()));
  }
  const bad = (message) => new HttpError(400, message);
  const clean = (fn) => {
    try {
      return fn();
    } catch (error) {
      throw bad(error.message);
    }
  };

  async function openMailbox(me, address) {
    const mailbox = await store.getMailbox(String(address).toLowerCase());
    if (!mailbox || !canUseMailbox(me, mailbox, mailbox.members?.includes(me.email) ? null : await linkedFor(me))) throw new HttpError(404, 'Mailbox not found.');
    return mailbox;
  }

  async function openThread(me, address, threadId) {
    const mailbox = await openMailbox(me, address);
    const thread = await store.getThread(mailbox.address, threadId);
    if (!thread) throw new HttpError(404, 'Conversation not found.');
    return { mailbox, thread };
  }

  const mailboxOut = (m, me, counts = {}) => ({
    address: m.address,
    displayName: m.displayName || '',
    description: m.description || '',
    avatar: m.avatar || null,
    color: m.color || '',
    signature: m.signature || '',
    catchAll: Boolean(m.catchAll),
    members: canManageMailboxes(me) ? m.members || [] : undefined,
    lastReceivedAt: m.lastReceivedAt || null,
    ...counts,
  });

  const threadOut = (t) => ({
    id: t.threadId,
    subject: t.subject,
    status: t.status,
    trashedAt: t.trashedAt || null,
    assignee: t.assignee || null,
    unread: Boolean(t.unread),
    participants: t.participants || [],
    lastMessageAt: t.lastMessageAt,
    lastDirection: t.lastDirection,
    lastFrom: t.lastFrom || null,
    snippet: t.snippet || '',
    messageCount: t.messageCount || 0,
    attachmentCount: t.attachmentCount || 0,
  });

  const messageOut = (m, html) => ({
    id: m.id,
    direction: m.direction,
    from: m.from,
    to: m.to,
    cc: m.cc,
    replyTo: m.replyTo || [],
    subject: m.subject,
    text: m.text,
    textTruncated: Boolean(m.textTruncated),
    html,
    attachments: (m.attachments || []).map(({ filename, contentType, size }) => ({ filename, contentType, size })),
    verdicts: m.verdicts,
    sentBy: m.sentBy,
    createdAt: m.createdAt,
  });

  // Setup checklist for the super admin: is each domain verified for sending, and is SES out of the sandbox?
  async function sendingStatus() {
    const [account, identities] = await Promise.all([
      ses.send(new GetAccountCommand({})).catch(() => null),
      Promise.all(
        domains.map((domain) =>
          ses
            .send(new GetEmailIdentityCommand({ EmailIdentity: domain }))
            .then((identity) => ({ domain, sending: Boolean(identity.VerifiedForSendingStatus), dkim: identity.DkimAttributes?.Status || null }))
            .catch(() => ({ domain, sending: false, dkim: 'NOT_SET_UP' })),
        ),
      ),
    ]);
    return { sandbox: account ? !account.ProductionAccessEnabled : null, domains: identities };
  }

  // `html`: optional HTML body. `signed`: the text already has the signature in it.
  // `attachments`: [{ filename, contentType, content: Buffer }]; each is also stored with the message.
  async function send(me, mailbox, { to, cc, subject, text, html = null, inReplyTo, references, threadId, attachments = [], signed = false }) {
    const body = signed ? String(text) : withSignature(text, mailbox.signature);
    if (!to.length) throw bad('Add at least one recipient.');
    if (!String(text || '').trim()) throw bad('Write a message first.');
    const raw = buildRawEmail({
      from: { name: mailbox.displayName || '', address: mailbox.address },
      to,
      cc,
      subject,
      text: body,
      html,
      inReplyTo,
      references,
      attachments,
    });
    let sent;
    try {
      sent = await ses.send(new SendEmailCommand({
        FromEmailAddress: mailbox.address,
        Destination: { ToAddresses: to, CcAddresses: cc },
        Content: { Raw: { Data: Buffer.from(raw) } },
      }));
    } catch (error) {
      console.error('SES send failed', error);
      if (/not verified/i.test(error.message)) {
        throw bad('Amazon SES is still in sandbox mode, so mail can only go to addresses verified in SES. Request production access to email anyone.');
      }
      throw bad(`Couldn’t send: ${error.message}`);
    }
    const id = newId();
    const rawKey = `outbound/${id}.eml`;
    await store.putObject(rawKey, raw, 'message/rfc822');
    // Own copies, so deleting this conversation never removes another one's files.
    const stored = [];
    for (const [n, a] of attachments.entries()) {
      const key = `attachments/${id}/${n}/${safeFilename(a.filename)}`;
      await store.putObject(key, a.content, a.contentType || 'application/octet-stream');
      stored.push({ filename: a.filename, contentType: a.contentType || 'application/octet-stream', size: a.content.length, key });
    }
    const { thread } = await store.saveMessage(
      mailbox.address,
      {
        id,
        direction: 'out',
        from: { name: mailbox.displayName || '', address: mailbox.address },
        to,
        cc,
        subject,
        text: body,
        html,
        // SES replaces our Message-ID with its own; replies reference that one.
        headerMessageId: `<${sent.MessageId}@email.amazonses.com>`,
        rawKey,
        attachments: stored,
        sentBy: me.email,
      },
      threadId ? { threadId } : {},
    );
    return thread;
  }

  route('GET', '/mail/mailboxes', async (me) => {
    const all = await store.listMailboxes();
    const linked = await linkedFor(me, all);
    const mailboxes = all.filter((m) => canUseMailbox(me, m, linked));
    const out = await Promise.all(
      mailboxes.map(async (m) => {
        const [openCount, spamCount, trashCount] = await Promise.all(['open', 'spam', 'trash'].map((status) => store.countThreads(m.address, status)));
        return mailboxOut(m, me, { openCount, spamCount, trashCount });
      }),
    );
    out.sort((a, b) => a.address.localeCompare(b.address));
    return {
      mailboxes: out,
      domains,
      canManage: canManageMailboxes(me),
      staff: isMailStaff(me.globalRole),
      setup: canManageMailboxes(me) ? await sendingStatus() : undefined,
    };
  });

  route('POST', '/mail/mailboxes', async (me, _p, body) => {
    if (!canManageMailboxes(me)) throw new HttpError(403, 'Only the super admin creates mailboxes.');
    const address = clean(() => cleanMailboxAddress(body.address, domains));
    const members = clean(() => cleanEmailList(body.members, { label: 'member email' }));
    const existing = await store.listMailboxes();
    if (existing.some((m) => m.address === address)) throw new HttpError(409, `${address} already exists.`);
    if (body.catchAll && existing.some((m) => m.catchAll && m.address.endsWith(`@${address.split('@')[1]}`))) {
      throw bad(`@${address.split('@')[1]} already has a catch-all mailbox.`);
    }
    const mailbox = {
      PK: `MAILBOX#${address}`,
      SK: 'META',
      GSI1PK: 'MAILBOX',
      GSI1SK: address,
      address,
      displayName: String(body.displayName || '').trim().slice(0, 80),
      members,
      catchAll: Boolean(body.catchAll),
      createdAt: new Date().toISOString(),
      createdBy: me.email,
    };
    await store.putMailbox(mailbox);
    return [201, { mailbox: mailboxOut(mailbox, me, { openCount: 0 }) }];
  });

  route('PATCH', '/mail/mailboxes/{address}', async (me, { address }, body) => {
    if (!canManageMailboxes(me)) throw new HttpError(403, 'Only the super admin changes mailboxes.');
    const mailbox = await openMailbox(me, address);
    const next = { ...mailbox };
    if ('displayName' in body) next.displayName = String(body.displayName || '').trim().slice(0, 80);
    if ('members' in body) next.members = clean(() => cleanEmailList(body.members, { label: 'member email' }));
    if ('catchAll' in body) {
      const domain = mailbox.address.split('@')[1];
      if (body.catchAll && (await store.listMailboxes()).some((m) => m.catchAll && m.address !== mailbox.address && m.address.endsWith(`@${domain}`))) {
        throw bad(`@${domain} already has a catch-all mailbox.`);
      }
      next.catchAll = Boolean(body.catchAll);
    }
    await store.putMailbox(next);
    return { mailbox: mailboxOut(next, me) };
  });

  // Anyone who can use a mailbox can edit its profile (name, photo, colour, description, signature).
  route('PATCH', '/mail/mailboxes/{address}/profile', async (me, { address }, body) => {
    const mailbox = await openMailbox(me, address);
    const changes = clean(() => cleanMailboxProfile(body));
    const next = { ...mailbox, ...changes, profileUpdatedAt: new Date().toISOString(), profileUpdatedBy: me.email };
    if (changes.avatar === null) delete next.avatar;
    await store.putMailbox(next);
    return { mailbox: mailboxOut(next, me) };
  });

  route('DELETE', '/mail/mailboxes/{address}', async (me, { address }) => {
    if (!canManageMailboxes(me)) throw new HttpError(403, 'Only the super admin deletes mailboxes.');
    const mailbox = await openMailbox(me, address);
    await store.deleteMailbox(mailbox.address);
    return { deleted: true };
  });

  route('GET', '/mail/mailboxes/{address}/threads', async (me, { address }, _b, query) => {
    const mailbox = await openMailbox(me, address);
    if (query.get('status') === 'sent') {
      const { threads, cursor } = await store.listSent(mailbox.address, { cursor: query.get('cursor') || undefined });
      return { threads: threads.map((t) => ({ ...threadOut(t), sentAt: t.sentAt, sentTo: t.sentTo || null })), cursor };
    }
    const status = THREAD_STATUSES.includes(query.get('status')) ? query.get('status') : 'open';
    const { threads, cursor } = await store.listThreads(mailbox.address, status, { cursor: query.get('cursor') || undefined });
    return { threads: threads.map(threadOut), cursor };
  });

  route('POST', '/mail/mailboxes/{address}/send', async (me, { address }, body) => {
    const mailbox = await openMailbox(me, address);
    const to = clean(() => cleanEmailList(body.to, { label: 'recipient', max: 20 }));
    const cc = clean(() => cleanEmailList(body.cc, { label: 'recipient', max: 20 }));
    const subject = String(body.subject || '').trim().slice(0, 300);
    if (!subject) throw bad('Add a subject.');
    const thread = await send(me, mailbox, { to, cc, subject, text: String(body.text || '').slice(0, 100_000) });
    return [201, { thread: threadOut(thread) }];
  });

  route('GET', '/mail/mailboxes/{address}/threads/{thread}', async (me, { address, thread: threadId }) => {
    const { mailbox, thread } = await openThread(me, address, threadId);
    const messages = await store.listMessages(threadId);
    const withHtml = await Promise.all(
      messages.map(async (m) => messageOut(m, m.htmlKey ? (await store.readObject(m.htmlKey)).toString('utf8') : null)),
    );
    const current = thread.unread ? await store.updateThread(mailbox.address, threadId, { unread: false }) : thread;
    return { thread: threadOut(current), messages: withHtml };
  });

  route('PATCH', '/mail/mailboxes/{address}/threads/{thread}', async (me, { address, thread: threadId }, body) => {
    const { mailbox } = await openThread(me, address, threadId);
    const changes = {};
    if ('status' in body) {
      if (![...THREAD_STATUSES, 'restore'].includes(body.status)) throw bad('Unknown status.');
      const thread = await store.getThread(mailbox.address, threadId);
      Object.assign(changes, threadActionChanges(thread, body.status) || {});
    }
    if ('assignee' in body) {
      changes.assignee = body.assignee ? clean(() => cleanEmailList([body.assignee], { label: 'assignee' })[0]) : null;
    }
    if ('unread' in body) changes.unread = Boolean(body.unread);
    const thread = await store.updateThread(mailbox.address, threadId, changes);
    return { thread: threadOut(thread) };
  });

  route('DELETE', '/mail/mailboxes/{address}/threads/{thread}', async (me, { address, thread: threadId }) => {
    const { mailbox, thread } = await openThread(me, address, threadId);
    if (!PURGEABLE_STATUSES.includes(thread.status)) throw bad('Move the conversation to Trash first.');
    await store.deleteThread(mailbox.address, threadId);
    return { deleted: true };
  });

  route('POST', '/mail/mailboxes/{address}/threads/bulk', async (me, { address }, body) => {
    const mailbox = await openMailbox(me, address);
    if (!BULK_ACTIONS.includes(body.action)) throw bad('Unknown action.');
    const ids = Array.isArray(body.ids) ? [...new Set(body.ids.map(String))].slice(0, 100) : [];
    if (!ids.length) throw bad('Select at least one conversation.');
    let done = 0;
    for (const threadId of ids) {
      const thread = await store.getThread(mailbox.address, threadId);
      if (!thread) continue;
      if (body.action === 'delete') {
        if (!PURGEABLE_STATUSES.includes(thread.status)) continue;
        await store.deleteThread(mailbox.address, threadId);
      } else {
        const changes = threadActionChanges(thread, body.action);
        if (!changes) continue;
        await store.updateThread(mailbox.address, threadId, changes);
      }
      done += 1;
    }
    return { done };
  });

  // Deletes everything in Trash (or Spam) for good, for up to ~20 seconds per call (API Gateway gives
  // up at 30); the app calls again while `remaining` is above zero.
  route('POST', '/mail/mailboxes/{address}/empty', async (me, { address }, body) => {
    const mailbox = await openMailbox(me, address);
    const folder = body.folder === 'spam' ? 'spam' : 'trash';
    const deadline = Date.now() + 20_000;
    let deleted = 0;
    let threads;
    do {
      ({ threads } = await store.listThreads(mailbox.address, folder, { limit: 25 }));
      for (const thread of threads) {
        if (Date.now() > deadline) break;
        await store.deleteThread(mailbox.address, thread.threadId);
        deleted += 1;
      }
    } while (threads.length && Date.now() < deadline);
    return { deleted, remaining: await store.countThreads(mailbox.address, folder) };
  });

  route('POST', '/mail/mailboxes/{address}/threads/{thread}/reply', async (me, { address, thread: threadId }, body) => {
    const { mailbox, thread } = await openThread(me, address, threadId);
    const messages = await store.listMessages(threadId);
    const last = messages.at(-1);
    const to = clean(() => cleanEmailList(body.to, { label: 'recipient', max: 20 }));
    const cc = clean(() => cleanEmailList(body.cc, { label: 'recipient', max: 20 }));
    const ids = messages.map((m) => m.headerMessageId).filter(Boolean);
    const updated = await send(me, mailbox, {
      to,
      cc,
      subject: replySubject(thread.subject),
      text: quoteReply(String(body.text || '').slice(0, 100_000), body.quote === false ? null : last),
      inReplyTo: ids.at(-1),
      references: ids.slice(-10),
      threadId,
    });
    return [201, { thread: threadOut(updated) }];
  });

  route('POST', '/mail/mailboxes/{address}/threads/{thread}/forward', async (me, { address, thread: threadId }, body) => {
    const { mailbox } = await openThread(me, address, threadId);
    const original = (await store.listMessages(threadId)).find((m) => m.id === body.messageId);
    if (!original) throw new HttpError(404, 'Message not found.');
    const to = clean(() => cleanEmailList(body.to, { label: 'recipient', max: 20 }));
    const cc = clean(() => cleanEmailList(body.cc, { label: 'recipient', max: 20 }));
    const html = original.htmlKey ? (await store.readObject(original.htmlKey)).toString('utf8') : null;
    const note = String(body.text || '').slice(0, 100_000).trim();
    const content = forwardContent(mailbox.signature ? withSignature(note, mailbox.signature) : note, original, html);
    const attachments = [];
    if (body.attachments !== false) {
      let total = 0;
      for (const a of original.attachments || []) {
        total += a.size || 0;
        // SES takes up to 40 MB per raw message, and base64 grows files by a third.
        if (total > 25 * 1024 * 1024) throw bad('The attachments are too big to forward together (25 MB at most). Forward without them.');
        attachments.push({ filename: a.filename, contentType: a.contentType, content: await store.readObject(a.key) });
      }
    }
    const thread = await send(me, mailbox, { to, cc, subject: forwardSubject(original.subject), text: content.text, html: content.html, attachments, signed: true });
    return [201, { thread: threadOut(thread) }];
  });

  route('GET', '/mail/mailboxes/{address}/threads/{thread}/messages/{msg}/attachments/{n}', async (me, { address, thread: threadId, msg, n }) => {
    await openThread(me, address, threadId);
    const message = (await store.listMessages(threadId)).find((m) => m.id === msg);
    const attachment = message?.attachments?.[Number(n)];
    if (!attachment) throw new HttpError(404, 'Attachment not found.');
    const url = await getSignedUrl(
      s3,
      new GetObjectCommand({
        Bucket: bucket,
        Key: attachment.key,
        ResponseContentDisposition: `attachment; filename="${attachment.filename.replace(/"/g, '')}"`,
      }),
      { expiresIn: 300 },
    );
    return { url, filename: attachment.filename };
  });

  // ---------------------------------------------------------------- workspaces linked to domains

  route('GET', '/mail/links', async (me) => {
    if (!canManageMailboxes(me)) throw new HttpError(403, 'Only the super admin links workspaces to mail domains.');
    const [map, workspaces, mailboxes] = await Promise.all([links ? links.read() : {}, allWorkspaces(), store.listMailboxes()]);
    const current = cleanMailLinks(map, domains);
    return {
      links: current,
      inbox: Object.fromEntries(domains.map((d) => [d, sharedMailbox(d, mailboxes)?.address || null])),
      workspaces: workspaces.map((w) => ({ id: w.id, name: w.name })).sort((a, b) => a.name.localeCompare(b.name)),
      suggestions: suggestMailLinks(workspaces, domains),
    };
  });

  // Linking a domain that has no mailbox yet creates its support@ inbox.
  route('PUT', '/mail/links/{domain}', async (me, { domain }, body) => {
    if (!canManageMailboxes(me)) throw new HttpError(403, 'Only the super admin links workspaces to mail domains.');
    if (!links) throw bad('Workspace links aren’t available here.');
    const name = String(domain).toLowerCase();
    if (!domains.includes(name)) throw new HttpError(404, 'Unknown mail domain.');
    const known = new Set((await allWorkspaces()).map((w) => w.id));
    const ids = (Array.isArray(body.workspaces) ? body.workspaces : []).map(String).filter((id) => known.has(id));
    const next = cleanMailLinks({ ...(await links.read()), [name]: ids }, domains);
    if (!ids.length) delete next[name];
    await links.write(next);
    let created = null;
    const mailboxes = await store.listMailboxes();
    if (ids.length && !sharedMailbox(name, mailboxes)) {
      const address = `support@${name}`;
      const label = name.split('.')[0];
      created = {
        PK: `MAILBOX#${address}`, SK: 'META', GSI1PK: 'MAILBOX', GSI1SK: address, address,
        displayName: `${label.charAt(0).toUpperCase()}${label.slice(1)} Support`,
        members: [], catchAll: false, createdAt: new Date().toISOString(), createdBy: me.email,
      };
      await store.putMailbox(created);
    }
    return { links: next, inbox: created?.address || sharedMailbox(name, mailboxes)?.address || null, created: Boolean(created) };
  });
}
