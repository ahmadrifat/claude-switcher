const test = require('node:test');
const assert = require('node:assert');
const { rank, pickBest, needsWrapUp, burnRate, nextWakeAt } = require('../lib/picker');

const H = 3600000, M = 60000;
const now = Date.parse('2026-12-11T02:00:00Z');
const acct = (id, extra = {}) => ({ id, email: `${id}@x`, plan: 'Pro', codeSignedIn: true, ...extra });
const use = (five, fiveIn, seven, sevenIn, extra = {}) => ({
  fiveHour: five, sevenDay: seven, fiveHourResetsAt: now + fiveIn, sevenDayResetsAt: now + sevenIn, updatedAt: now, ...extra,
});

test('worked example: C wins (5-hour resets soon, weekly expires tomorrow)', () => {
  const accounts = ['A', 'B', 'C', 'D'].map(id => acct(id));
  const usage = {
    A: use(93, 3 * H, 40, 5 * 24 * H),
    B: use(30, 4 * H, 85, 6 * 24 * H),
    C: use(60, 15 * M, 50, 20 * H),
    D: use(10, 5 * H, 70, 3 * 24 * H),
  };
  const r = rank(accounts, usage, { now, excludeId: 'A' });
  assert.strictEqual(r[0].account.id, 'C');
  assert.strictEqual(r[1].account.id, 'D');
  assert.strictEqual(r[2].account.id, 'B');
  assert.ok(!r.find(x => x.account.id === 'A').eligible);
});

test('excludes signed-out, nearly full, failed and just-left accounts', () => {
  const accounts = [acct('a', { codeSignedIn: false }), acct('b'), acct('c'), acct('d'), acct('e')];
  const usage = {
    a: use(0, H, 0, 24 * H), b: use(92, H, 10, 24 * H), c: use(10, H, 91, 24 * H),
    d: use(10, 2 * H, 10, 48 * H), e: use(20, H, 20, 72 * H),
  };
  const r = rank(accounts, usage, { now, failedAt: { d: now - 5 * M } });
  const by = id => r.find(x => x.account.id === id);
  assert.match(by('a').reason, /not signed in/);
  assert.match(by('b').reason, /5-hour/);
  assert.match(by('c').reason, /weekly/);
  assert.match(by('d').reason, /failed/);
  assert.ok(by('e').eligible);
  assert.strictEqual(pickBest(accounts, usage, { now, failedAt: { d: now - 5 * M } }).account.id, 'e');
});

test('plan weight: Max at 50% beats Pro at 20%', () => {
  const accounts = [acct('pro'), acct('max', { plan: 'Max' })];
  const usage = { pro: use(20, 4 * H, 20, 5 * 24 * H), max: use(50, 4 * H, 50, 5 * 24 * H) };
  assert.strictEqual(pickBest(accounts, usage, { now }).account.id, 'max');
});

test('tier (pinned order) wins over score', () => {
  const accounts = [acct('work', { tier: 2 }), acct('home', { tier: 1 })];
  const usage = { work: use(0, 4 * H, 0, 5 * 24 * H), home: use(60, 4 * H, 60, 5 * 24 * H) };
  assert.strictEqual(pickBest(accounts, usage, { now }).account.id, 'home');
});

test('a window past its reset time counts as fresh', () => {
  const accounts = [acct('a')];
  const usage = { a: use(97, -10 * M, 20, 3 * 24 * H) };
  assert.ok(pickBest(accounts, usage, { now }));
});

test('no bounce back before the 5-hour reset', () => {
  const accounts = [acct('a'), acct('b')];
  const usage = { a: use(40, 2 * H, 40, 3 * 24 * H), b: use(10, 2 * H, 10, 3 * 24 * H) };
  const r = rank(accounts, usage, { now, leftAt: { b: { at: now - 10 * M, resetsAt: now + 2 * H } } });
  assert.match(r.find(x => x.account.id === 'b').reason, /switched away/);
  assert.strictEqual(r[0].account.id, 'a');
});

test('near tie goes to the account idle longest', () => {
  const accounts = [acct('a'), acct('b')];
  const usage = { a: use(20, 4 * H, 20, 5 * 24 * H), b: use(21, 4 * H, 21, 5 * 24 * H) };
  const best = pickBest(accounts, usage, { now, lastUsedAt: { a: now - 10 * M, b: now - 10 * H } });
  assert.strictEqual(best.account.id, 'b');
});

test('nobody eligible: wake at the earliest reset', () => {
  const accounts = [acct('a'), acct('b')];
  const usage = { a: use(99, 30 * M, 20, 3 * 24 * H), b: use(50, 3 * H, 95, 2 * H) };
  const r = rank(accounts, usage, { now });
  assert.strictEqual(pickBest(accounts, usage, { now }), null);
  assert.strictEqual(nextWakeAt(r, now), now + 30 * M + M);
});

test('wrap-up triggers: threshold, burn rate, hard limit', () => {
  assert.strictEqual(needsWrapUp(use(95, H, 10, H), now).wrap, true);
  assert.strictEqual(needsWrapUp(use(50, H, 96, H), now).wrap, true);
  assert.strictEqual(needsWrapUp(use(50, H, 50, H), now).wrap, false);
  const samples = [{ at: now - 30 * M, fiveHour: 60 }, { at: now, fiveHour: 85 }]; // 50%/h -> 18 min left
  assert.strictEqual(needsWrapUp(use(85, H, 10, H, { samples }), now, { wrapMinutesLeft: 20 }).wrap, true);
  assert.strictEqual(needsWrapUp(use(85, H, 10, H, { samples }), now, { wrapMinutesLeft: 10 }).wrap, false);
  assert.strictEqual(needsWrapUp({ limited: true }, now).wrap, true);
  assert.strictEqual(Math.round(burnRate(samples, now)), 50);
});
