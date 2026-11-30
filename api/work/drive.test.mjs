import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accessOf, canMoveInto, cleanName, cleanNote, descendants, fileKind, noteText, upsertShare, usedBytes } from './drive-model.mjs';
import { cleanTarget, cleanWebhookUrl, maskUrl, outboundPayload, parseInbound } from './connect-model.mjs';

const tree = () => {
  const items = [
    { id: 'root', kind: 'folder', owner: 'a@x.com', parent: null, shares: [{ email: 'b@x.com', role: 'viewer' }] },
    { id: 'sub', kind: 'folder', owner: 'a@x.com', parent: 'root', shares: [{ email: 'c@x.com', role: 'editor' }] },
    { id: 'f1', kind: 'file', owner: 'a@x.com', parent: 'sub', size: 100 },
    { id: 'f2', kind: 'file', owner: 'a@x.com', parent: null, size: 50, shares: [{ email: 'b@x.com', role: 'editor' }] },
  ];
  const byId = (id) => items.find((i) => i.id === id) || null;
  return { items, byId };
};

test('drive access: owner, shares on folders reach inside, strongest wins', () => {
  const { byId } = tree();
  assert.equal(accessOf(byId('f1'), 'a@x.com', byId), 'owner');
  assert.equal(accessOf(byId('f1'), 'b@x.com', byId), 'viewer');
  assert.equal(accessOf(byId('f1'), 'c@x.com', byId), 'editor');
  assert.equal(accessOf(byId('root'), 'c@x.com', byId), null);
  assert.equal(accessOf(byId('f2'), 'b@x.com', byId), 'editor');
  assert.equal(accessOf(byId('f2'), 'z@x.com', byId), null);
});

test('drive moves, contents and space used', () => {
  const { items, byId } = tree();
  assert.equal(canMoveInto(byId('root'), byId('sub'), byId), false);
  assert.equal(canMoveInto(byId('sub'), byId('sub'), byId), false);
  assert.equal(canMoveInto(byId('f2'), byId('sub'), byId), true);
  assert.equal(canMoveInto(byId('f2'), byId('f1'), byId), false);
  assert.deepEqual(descendants('root', items).map((i) => i.id), ['sub', 'f1']);
  assert.equal(usedBytes(items), 150);
});

test('drive names, shares and file kinds', () => {
  assert.equal(cleanName('  a/b\\c  '), 'a b c');
  assert.throws(() => cleanName(' .. '), /Give it/);
  assert.deepEqual(upsertShare([{ email: 'b@x.com', role: 'viewer' }], 'b@x.com', 'editor'), [{ email: 'b@x.com', role: 'editor' }]);
  assert.equal(upsertShare([], 'c@x.com', 'owner')[0].role, 'viewer');
  assert.equal(fileKind('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'x.xlsx'), 'sheet');
  assert.equal(fileKind('', 'report.PDF'), 'pdf');
  assert.equal(fileKind('image/png', 'a.png'), 'image');
});

test('notes: clean fields and plain text', () => {
  assert.throws(() => cleanNote({ title: ' ', body: '' }), /Write something/);
  const n = cleanNote({ title: 'Trip', body: 'Pack', checklist: [{ text: 'Passport', done: true }, { text: ' ' }, { text: 'Tickets' }], color: 'neon', labels: ['a', 'A', 'b'] });
  assert.equal(n.color, 'default');
  assert.deepEqual(n.labels, ['a', 'b']);
  assert.equal(n.checklist.length, 2);
  assert.equal(noteText(n), 'Trip\n\nPack\n\n☑ Passport\n☐ Tickets');
  // An existing note may be emptied.
  assert.equal(cleanNote({ title: '' }, { id: 'n1', title: 'x' }).title, '');
});

test('connections accept only each service’s own webhook hosts', () => {
  assert.equal(cleanWebhookUrl('slack', 'https://hooks.slack.com/services/T000/B000/XXXX'), 'https://hooks.slack.com/services/T000/B000/XXXX');
  assert.throws(() => cleanWebhookUrl('slack', 'https://hooks.slack.com.evil.com/services/x'), /isn’t a Slack/);
  assert.throws(() => cleanWebhookUrl('slack', 'http://hooks.slack.com/services/x'), /isn’t a Slack/);
  assert.throws(() => cleanWebhookUrl('slack', 'https://169.254.169.254/latest'), /isn’t a Slack/);
  assert.ok(cleanWebhookUrl('discord', 'https://discord.com/api/webhooks/123/abc-DEF'));
  assert.ok(cleanWebhookUrl('gchat', 'https://chat.googleapis.com/v1/spaces/AAAA/messages?key=k&token=t'));
  assert.ok(cleanWebhookUrl('teams', 'https://prod-12.westus.logic.azure.com/workflows/abc/triggers/manual/paths/invoke?sig=x'));
  assert.ok(cleanWebhookUrl('teams', 'https://contoso.webhook.office.com/webhookb2/abc'));
  assert.throws(() => cleanWebhookUrl('teams', 'https://office.com.attacker.net/x'), /isn’t a Microsoft Teams/);
  assert.equal(cleanWebhookUrl('webhook', 'anything'), null);
  assert.equal(maskUrl('https://hooks.slack.com/services/T/B/abcdef123456'), 'hooks.slack.com/…123456');
});

test('connections: each service’s payload, and reading what comes in', () => {
  assert.deepEqual(outboundPayload('slack', { text: 'Hi', from: 'Ada', link: { title: 'Plan <v2>', url: 'https://lyrsoft.com/x' } }).text, 'Ada (via Lyrsoft): Hi\n<https://lyrsoft.com/x|Plan v2>');
  assert.equal(outboundPayload('discord', { text: 'Hi' }).content, 'Hi');
  assert.equal(outboundPayload('teams', { text: 'Hi' }).attachments[0].content.body[0].text, 'Hi');
  assert.throws(() => outboundPayload('webhook', { text: 'x' }), /only receives/);
  assert.deepEqual(parseInbound({ type: 'url_verification', challenge: 'abc' }), { challenge: 'abc' });
  assert.deepEqual(parseInbound({ command: '/lyr', text: 'ship it', user_name: 'sam' }), { text: 'ship it', from: 'sam', source: 'Slack', reply: true });
  assert.equal(parseInbound({ event: { bot_id: 'B1', text: 'loop' } }).text, '');
  assert.equal(parseInbound({ type: 'message', from: { name: 'Kim' }, text: '<at>Lyr</at> hello <b>there</b>' }).text, 'hello there');
  assert.equal(parseInbound({ space: {}, message: { text: '@Lyr hi', argumentText: ' hi' }, user: { displayName: 'Lee' } }).from, 'Lee');
  assert.deepEqual(parseInbound({ content: 'yo', username: 'bot' }), { text: 'yo', from: 'bot', source: '' });
  assert.deepEqual(cleanTarget({ type: 'chat', conv: 'grp.0123456789abcdef01234567' }), { type: 'chat', conv: 'grp.0123456789abcdef01234567' });
  assert.equal(cleanTarget({ type: 'chat', conv: '../x' }), null);
});
