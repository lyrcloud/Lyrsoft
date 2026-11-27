import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanShowcase } from './showcase.mjs';
import { ValidationError } from './model.mjs';

test('clients submit portfolio work only, always for review', () => {
  const entry = cleanShowcase({ type: 'partner', status: 'live', title: 'Soap shop', url: 'https://soap.example', description: 'A shop on Lyrcloud CDN.', platforms: ['Lyrcloud', 'Nope'], builtBy: 'lyrsoft' });
  assert.equal(entry.type, 'portfolio');
  assert.equal(entry.status, 'pending');
  assert.equal(entry.builtBy, 'client');
  assert.deepEqual(entry.platforms, ['Lyrcloud']);
  assert.throws(() => cleanShowcase({ title: 'x', url: 'javascript:alert(1)', description: 'long enough text' }), ValidationError);
  assert.throws(() => cleanShowcase({ title: 'x', description: 'long enough text' }), ValidationError);
});

test('staff add partners and Lyrsoft work, live straight away', () => {
  const partner = cleanShowcase({ type: 'partner', status: 'live', title: 'Acme', url: 'https://acme.example', imageUrl: 'https://acme.example/logo.png' }, { staff: true });
  assert.equal(partner.type, 'partner');
  assert.equal(partner.status, 'live');
  assert.throws(() => cleanShowcase({ type: 'partner', title: 'No site' }, { staff: true }), ValidationError);
  assert.equal(cleanShowcase({ title: 'Lyrshop', description: 'Our marketplace.', builtBy: 'lyrsoft' }, { staff: true }).builtBy, 'lyrsoft');
});
