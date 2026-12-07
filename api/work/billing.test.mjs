import assert from 'node:assert/strict';
import test from 'node:test';
import { currentPlan, extendPaidThrough, paidPlan, priceCents } from '../../lyrsoft/plans.js';

test('plan prices: yearly is ten months, free and enterprise are not sold online', () => {
  assert.equal(priceCents('starter', 'month'), 1900);
  assert.equal(priceCents('business', 'year'), 49000);
  assert.equal(priceCents('free', 'month'), null);
  assert.equal(priceCents('enterprise', 'month'), null);
  assert.equal(priceCents('starter', 'week'), null);
  assert.equal(paidPlan('nope'), null);
});

test('paying adds on before the end, starts today after it lapsed, and keeps month ends sane', () => {
  const now = new Date('2026-11-27T10:00:00Z');
  assert.equal(extendPaidThrough(null, 'month', now), '2026-12-27T10:00:00.000Z');
  assert.equal(extendPaidThrough('2026-12-10T00:00:00.000Z', 'month', now), '2027-01-10T00:00:00.000Z');
  assert.equal(extendPaidThrough('2026-01-01T00:00:00.000Z', 'year', now), '2027-11-27T10:00:00.000Z');
  assert.equal(extendPaidThrough(null, 'month', new Date('2027-01-31T00:00:00Z')), '2027-02-28T00:00:00.000Z');
});

test('a workspace is on its paid plan until the paid-through date, then Free', () => {
  const now = new Date('2026-11-27T10:00:00Z');
  assert.equal(currentPlan(null, now).plan, 'free');
  assert.equal(currentPlan({ plan: 'business', period: 'year', paidThrough: '2027-01-01T00:00:00Z' }, now).plan, 'business');
  const lapsed = currentPlan({ plan: 'starter', paidThrough: '2026-11-01T00:00:00Z' }, now);
  assert.equal(lapsed.plan, 'free');
  assert.equal(lapsed.lapsed, true);
  // Staff grants count until their date, Enterprise included; an ungranted Enterprise row doesn't.
  const granted = currentPlan({ plan: 'enterprise', granted: true, paidThrough: '2027-06-07T00:00:00Z' }, now);
  assert.equal(granted.plan, 'enterprise');
  assert.equal(granted.granted, true);
  assert.equal(currentPlan({ plan: 'enterprise', paidThrough: '2027-06-07T00:00:00Z' }, now).plan, 'free');
  assert.equal(currentPlan({ plan: 'enterprise', granted: true, paidThrough: '2027-06-07T00:00:00Z' }, new Date('2027-06-08T00:00:00Z')).plan, 'free');
});

test('paid tools: free trial for 14 days, then locked until a plan covers them', async () => {
  const { featureAccess, planCovers } = await import('../../lyrsoft/plans.js');
  const now = new Date('2026-11-27T00:00:00Z');
  assert.equal(featureAccess({ plan: 'free', trialStartedAt: '2026-11-20T00:00:00Z' }, 'marketing', now).state, 'trial');
  assert.equal(featureAccess({ plan: 'free', trialStartedAt: '2026-11-01T00:00:00Z' }, 'marketing', now).state, 'locked');
  assert.equal(featureAccess({ plan: 'starter', trialStartedAt: '2026-11-01T00:00:00Z' }, 'marketing', now).state, 'open');
  assert.equal(featureAccess({ plan: 'starter', trialStartedAt: '2026-11-01T00:00:00Z' }, 'seo', now).needs, 'business');
  assert.equal(featureAccess({ plan: 'free', trialStartedAt: '2026-11-01T00:00:00Z', exempt: true }, 'seo', now).state, 'open');
  assert.equal(planCovers('free', 'boards'), true);
});
