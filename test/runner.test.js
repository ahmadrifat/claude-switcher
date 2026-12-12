const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Runner, DONE, prompts } = require('../lib/runner');

const H = 3600000;

// A fake Claude Code: each turn calls script(turnNo, acct, opts) -> { text, limited?, handoff?, code? }
function harness(script, accountsSpec) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-'));
  const cwd = path.join(dir, 'proj');
  fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
  const handoffDir = path.join(dir, 'handoffs');
  fs.mkdirSync(handoffDir);
  const accounts = accountsSpec.map(([id]) => ({ id, email: `${id}@x`, plan: 'Pro', codeSignedIn: true }));
  const usage = Object.fromEntries(accountsSpec.map(([id, five, seven]) => [id, { fiveHour: five, sevenDay: seven, fiveHourResetsAt: Date.now() + 3 * H, sevenDayResetsAt: Date.now() + 100 * H, updatedAt: Date.now() }]));
  const calls = [];
  let n = 0;
  const claude = {
    run(_ud, acct, opts, onEvent, onExit) {
      const turn = ++n;
      calls.push({ turn, acct: acct.id, prompt: opts.prompt, sessionId: opts.sessionId });
      setImmediate(() => {
        onEvent({ type: 'system', subtype: 'init', session_id: 'sess-1' });
        const r = script(turn, acct, opts, usage) || {};
        if (r.handoff) {
          fs.writeFileSync(path.join(handoffDir, 'sess-1.json'), JSON.stringify({ sessionId: 'sess-1', cwd, accountId: acct.id, at: Date.now() - 500, status: 'pending', reason: 'test wrap' }));
          fs.writeFileSync(path.join(cwd, 'HANDOFF.md'), '# handoff');
        }
        if (!r.error && !r.noTools) onEvent({ type: 'user', message: { content: [{ type: 'tool_result', is_error: false }] } });
        onEvent({ type: 'result', is_error: !!r.error, result: r.error || r.text || '' });
        onExit({ code: r.code ?? 0, stderr: r.error || '' });
      });
      return `run${turn}`;
    },
    stop() {},
  };
  const notes = [];
  const runner = new Runner({
    userData: dir, claude, handoffDir,
    accounts: () => accounts, usage: id => usage[id], setLive() {}, refreshUsage: async () => {},
    authOk: async () => true, prepare() {}, wrapState: () => null, opts: () => ({}),
    lastUsedAt: () => ({}), markUsed() {}, setLimited: id => { usage[id].fiveHour = 100; usage[id].limited = true; usage[id].limitedUntil = Date.now() + H; },
    notify: (a, b) => notes.push(`${a}: ${b}`),
  });
  const done = id => new Promise(res => { const tick = () => { const t = runner.get(id); if (['done', 'failed', 'stopped', 'needs-input', 'waiting-limit'].includes(t.status) && !runner.live.get(id)?.runId) res(t); else setTimeout(tick, 20); }; tick(); });
  return { runner, cwd, calls, usage, notes, done };
}

test('finishes on one account when it says TASK_COMPLETE', async () => {
  const h = harness(() => ({ text: `All good.\n${DONE}` }), [['A', 10, 10], ['B', 50, 50]]);
  const t = h.runner.create({ cwd: h.cwd, prompt: 'do it' });
  const r = await h.done(t.id);
  assert.strictEqual(r.status, 'done');
  assert.strictEqual(h.calls.length, 1);
  assert.strictEqual(h.calls[0].acct, 'A');
  assert.ok(h.calls[0].prompt.includes(DONE));
});

test('handoff written near the limit: resumes the same session on the next account', async () => {
  const h = harness((turn, acct, opts, usage) => {
    if (turn === 1) { usage.A.fiveHour = 96; return { text: 'Handoff written to HANDOFF.md', handoff: true }; }
    return { text: `Finished.\n${DONE}` };
  }, [['A', 10, 10], ['B', 30, 30], ['C', 60, 60]]);
  const t = h.runner.create({ cwd: h.cwd, prompt: 'big job' });
  const r = await h.done(t.id);
  assert.strictEqual(r.status, 'done');
  assert.deepStrictEqual(h.calls.map(c => c.acct), ['A', 'B']);
  assert.strictEqual(h.calls[1].sessionId, 'sess-1');
  assert.strictEqual(h.calls[1].prompt, prompts.HANDOFF_CONTINUE);
  assert.strictEqual(r.switches.length, 1);
  assert.strictEqual(r.switches[0].kind, 'handoff');
  assert.ok(fs.readFileSync(h.runner.reportPath(t.id), 'utf8').includes('handoff written'));
});

test('hard limit hit without handoff: next account is told to check state first', async () => {
  const h = harness(turn => (turn === 1 ? { error: 'Claude AI usage limit reached', code: 1 } : { text: `ok\n${DONE}` }), [['A', 10, 10], ['B', 30, 30]]);
  const t = h.runner.create({ cwd: h.cwd, prompt: 'job' });
  const r = await h.done(t.id);
  assert.strictEqual(r.status, 'done');
  assert.deepStrictEqual(h.calls.map(c => c.acct), ['A', 'B']);
  assert.strictEqual(h.calls[1].prompt, prompts.LIMIT_CONTINUE);
});

test('keeps going across turns until complete', async () => {
  const h = harness(turn => ({ text: turn < 3 ? 'Made progress, more to do.' : `Done.\n${DONE}` }), [['A', 10, 10]]);
  const t = h.runner.create({ cwd: h.cwd, prompt: 'job' });
  const r = await h.done(t.id);
  assert.strictEqual(r.status, 'done');
  assert.strictEqual(h.calls.length, 3);
  assert.strictEqual(h.calls[1].prompt, prompts.CONTINUE);
});

test('every account out: waits for a reset instead of failing', async () => {
  const h = harness(() => ({ error: 'usage limit reached', code: 1 }), [['A', 10, 10], ['B', 95, 10]]);
  const t = h.runner.create({ cwd: h.cwd, prompt: 'job' });
  const r = await h.done(t.id);
  assert.strictEqual(r.status, 'waiting-limit');
  assert.ok(r.nextWakeAt > Date.now());
  h.runner.stop(t.id);
});

test('stops and asks when Claude keeps asking questions', async () => {
  const h = harness(() => ({ text: 'Which database should I use?' }), [['A', 10, 10]]);
  const t = h.runner.create({ cwd: h.cwd, prompt: 'job' });
  const r = await h.done(t.id);
  assert.strictEqual(r.status, 'needs-input');
  assert.strictEqual(h.calls.length, 2);
});

test('stops when turns make no progress (e.g. a hook blocks every tool)', async () => {
  const h = harness(() => ({ text: 'I am blocked: a hook rejects every write.', noTools: true }), [['A', 10, 10]]);
  const t = h.runner.create({ cwd: h.cwd, prompt: 'job' });
  const r = await h.done(t.id);
  assert.strictEqual(r.status, 'needs-input');
  assert.strictEqual(h.calls.length, 2);
});
