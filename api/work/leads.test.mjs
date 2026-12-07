import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanContact, contactSubject, contactText, leadsBoard, leadValues } from './leads.mjs';
import { cleanColumns, cleanGroups, cleanValues } from './model.mjs';

const valid = { name: ' Jane Founder ', email: 'Jane@Startup.io', company: 'Startup', service: 'Mobile app', budget: '$10k – $50k', message: 'We need an MVP for our logistics app.' };

test('contact form input is cleaned and validated', () => {
  const contact = cleanContact(valid);
  assert.equal(contact.name, 'Jane Founder');
  assert.equal(contact.email, 'jane@startup.io');
  assert.equal(cleanContact({ ...valid, service: '<script>' }).service, '');
  assert.throws(() => cleanContact({ ...valid, name: '' }), /name/);
  assert.throws(() => cleanContact({ ...valid, email: 'nope' }), /email/);
  assert.throws(() => cleanContact({ ...valid, message: 'hi' }), /more/);
  assert.equal(cleanContact({ ...valid, website: 'http://spam.example' }), null);
});

test('the leads board template passes board validation and accepts lead values', () => {
  const board = leadsBoard();
  const columns = cleanColumns(board.columns);
  cleanGroups(board.groups);
  const values = cleanValues(leadValues(cleanContact(valid)), columns);
  assert.equal(values.stage, 'new');
  assert.equal(values.email, 'jane@startup.io');
  assert.equal('followup' in values, false);
});

test('the inbox message carries the details and a link to the lead', () => {
  const contact = cleanContact(valid);
  assert.equal(contactSubject(contact), 'Website enquiry from Jane Founder (Startup)');
  const body = contactText(contact, 'https://lyrsoft.com/app/#/w/a/b/c?item=d');
  assert.match(body, /^We need an MVP/);
  assert.match(body, /Email: jane@startup.io/);
  assert.match(body, /Lead: https:\/\/lyrsoft.com\/app\//);
});

test('every product gets its own lead sheet, topics and wording', async () => {
  const { PRODUCTS } = await import('./leads.mjs');
  for (const product of Object.keys(PRODUCTS)) {
    const board = leadsBoard(product);
    const columns = cleanColumns(board.columns);
    cleanGroups(board.groups);
    const contact = cleanContact({ ...valid, product, service: PRODUCTS[product].topics[0] });
    assert.equal(contact.product, product);
    const values = cleanValues(leadValues(contact), columns);
    assert.equal(values.service, PRODUCTS[product].topics[0]);
    assert.equal('budget' in values, product === 'lyrsoft');
  }
  const pay = cleanContact({ ...valid, product: 'lyrpay', service: 'Developer API' });
  assert.equal(leadsBoard('lyrpay').name, 'Lyrpay leads');
  assert.equal(contactSubject(pay), 'Lyrpay enquiry from Jane Founder (Startup)');
  assert.match(contactText(pay, 'u'), /Topic: Developer API[\s\S]*Sent from the lyrpay.com contact form/);
  assert.equal(cleanContact({ ...valid, product: 'nope' }).product, 'lyrsoft');
  assert.equal(cleanContact({ ...valid, product: 'lyrtrip', service: 'Mobile app' }).service, '');
});

test('the lead widget offers the same topics as the lead sheets', async () => {
  const { readFileSync } = await import('node:fs');
  const { PRODUCTS } = await import('./leads.mjs');
  const widget = readFileSync(new URL('../../lyrsoft/lyr-leads.js', import.meta.url), 'utf8');
  for (const product of ['lyrcloud', 'lyrshop', 'lyrpay', 'lyrtrip']) {
    const line = widget.split('\n').find((l) => l.trim().startsWith(`${product}: {`));
    assert.ok(line, product);
    assert.deepEqual(JSON.parse(line.match(/topics: (\[.*\])/)[1].replace(/'/g, '"')), PRODUCTS[product].topics, product);
  }
});
