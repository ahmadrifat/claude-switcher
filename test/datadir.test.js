const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-'));
process.env.LOCALAPPDATA = path.join(tmp, 'local');
process.env.APPDATA = path.join(tmp, 'roaming');
process.env.USERPROFILE = path.join(tmp, 'home');
process.env.HOME = process.env.USERPROFILE;
fs.mkdirSync(process.env.USERPROFILE, { recursive: true });
delete process.env.CLAUDE_SWITCHER_HOME;
const datadir = require('../lib/datadir');
const home = process.env.USERPROFILE;

test('default folder is ~/.claude-switcher', () => {
  assert.deepStrictEqual(datadir.resolve(), { dir: path.join(home, '.claude-switcher'), source: 'default' });
});

test('moves the old data folder (newest copy) once, links and all', () => {
  const priv = path.join(process.env.LOCALAPPDATA, 'Packages', 'Claude_abc', 'LocalCache', 'Roaming', 'Claude Multi-Account');
  const plain = path.join(process.env.APPDATA, 'Claude Multi-Account');
  for (const d of [priv, plain]) { fs.mkdirSync(path.join(d, 'accounts', 'A'), { recursive: true }); fs.writeFileSync(path.join(d, 'accounts.json'), JSON.stringify({ from: d })); }
  const old = Date.now() / 1000 - 3600;
  fs.utimesSync(path.join(plain, 'accounts.json'), old, old);
  const target = path.join(tmp, 'projects'); fs.mkdirSync(target);
  fs.symlinkSync(target, path.join(priv, 'accounts', 'A', 'projects'), 'junction');
  const r = datadir.migrate();
  assert.strictEqual(r.moved, priv);
  const dir = datadir.dataDir();
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8')).from, priv);
  assert.strictEqual(fs.realpathSync(path.join(dir, 'accounts', 'A', 'projects')), fs.realpathSync(target));
  assert.ok(!fs.existsSync(priv));
  assert.deepStrictEqual(datadir.migrate(), {}); // only once
});

test('a move chosen in Settings happens at the next start and is remembered', () => {
  const to = path.join(tmp, 'elsewhere', 'data');
  assert.throws(() => datadir.requestMove(path.join(datadir.dataDir(), 'sub')), /inside/);
  datadir.requestMove(to);
  assert.strictEqual(datadir.dataDir(), path.join(home, '.claude-switcher')); // not yet
  const r = datadir.migrate();
  assert.strictEqual(r.to, to);
  assert.deepStrictEqual(datadir.resolve(), { dir: to, source: 'pointer' });
  assert.ok(fs.existsSync(path.join(to, 'accounts.json')));
  assert.ok(!fs.existsSync(path.join(home, '.claude-switcher')));
});

test('moving to another drive copies without links and never deletes through them', () => {
  const from = datadir.dataDir();
  const outside = path.join(tmp, 'projects');
  fs.writeFileSync(path.join(outside, 'keep.jsonl'), 'x');
  const to = path.join(tmp, 'other-drive', 'data');
  const real = fs.renameSync;
  fs.renameSync = (a, b) => { if (a === from) { const e = new Error('cross-device'); e.code = 'EXDEV'; throw e; } return real(a, b); };
  try { assert.strictEqual(datadir.moveDir(from, to), 'copied'); } finally { fs.renameSync = real; }
  assert.ok(fs.existsSync(path.join(to, 'accounts.json')));
  assert.ok(!fs.existsSync(path.join(to, 'accounts', 'A', 'projects'))); // link left out, recreated by the app
  assert.ok(!fs.existsSync(from));
  assert.strictEqual(fs.readFileSync(path.join(outside, 'keep.jsonl'), 'utf8'), 'x'); // link target untouched
});

test('CLAUDE_SWITCHER_HOME wins and cannot be changed from Settings', () => {
  process.env.CLAUDE_SWITCHER_HOME = path.join(tmp, 'env-dir');
  try {
    assert.strictEqual(datadir.resolve().source, 'env');
    assert.throws(() => datadir.requestMove(path.join(tmp, 'x')), /CLAUDE_SWITCHER_HOME/);
  } finally { delete process.env.CLAUDE_SWITCHER_HOME; }
});

test('a non-empty chosen folder gets a "Claude Switcher" folder inside it', () => {
  const c = path.join(tmp, 'chosen'); fs.mkdirSync(c); fs.writeFileSync(path.join(c, 'f'), '');
  assert.strictEqual(datadir.targetFor(c), path.join(c, 'Claude Switcher'));
  assert.strictEqual(datadir.targetFor(path.join(tmp, 'fresh')), path.join(tmp, 'fresh'));
});
