import assert from 'node:assert/strict';
import test from 'node:test';
import { planBoard, planFromText, templatePlan } from './start.mjs';
import { defaultBoard } from './model.mjs';

test('AI plans are read from JSON, even wrapped in prose, and capped', () => {
  const raw = 'Here you go:\n```json\n' + JSON.stringify({ title: 'Clinic booking app', summary: 'Booking for clinics.', phases: [{ name: 'Discover', tasks: [{ name: 'Interviews', days: 3, priority: 'high' }, { name: '' }] }, { name: '', tasks: [{ name: 'x' }] }], questions: ['Who pays?'] }) + '\n```';
  const plan = planFromText(raw);
  assert.equal(plan.title, 'Clinic booking app');
  assert.equal(plan.phases.length, 1);
  assert.deepEqual(plan.phases[0].tasks, [{ name: 'Interviews', days: 3, priority: 'high' }]);
  assert.equal(planFromText('no json here'), null);
  assert.equal(planFromText('{"phases": []}'), null);
});

test('a plan becomes a board: phases as groups, tasks with working-day due dates', () => {
  const { board, items } = planBoard(templatePlan('A shop for handmade soap', 'Web application'), defaultBoard, new Date('2026-11-27T00:00:00Z'));
  assert.equal(board.groups[0].title, 'Discover');
  assert.equal(items[0].groupId, 'p1');
  assert.equal(items[0].values.due, '2026-11-30'); // Friday + 1 working day = Monday
  assert.ok(items.every((item, i) => item.position === i));
});
