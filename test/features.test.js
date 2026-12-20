const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'feat-'));
process.env.USERPROFILE = path.join(tmp, 'home');
process.env.HOME = process.env.USERPROFILE;
fs.mkdirSync(process.env.USERPROFILE, { recursive: true });
const projects = require('../lib/projects');
const claudehome = require('../lib/claudehome');
const update = require('../lib/update');

const claudeDir = path.join(process.env.USERPROFILE, '.claude');
const slug = p => p.replace(/[^a-zA-Z0-9]/g, '-');
function conversation(cwd, id, title, extra = []) {
  const dir = path.join(claudeDir, 'projects', slug(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const lines = [
    { type: 'user', cwd, timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: `work in ${cwd}\\src please` } },
    ...(title ? [{ type: 'custom-title', customTitle: title }] : []),
    ...extra,
  ];
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  return dir;
}

const projA = path.join(tmp, 'work', 'Alpha');
const projAB = path.join(tmp, 'work', 'Alpha Beta'); // shares a prefix with Alpha
fs.mkdirSync(path.join(projA, 'src'), { recursive: true });
fs.mkdirSync(path.join(projA, 'node_modules', 'x'), { recursive: true });
fs.writeFileSync(path.join(projA, 'src', 'a.txt'), 'A');
fs.writeFileSync(path.join(projA, 'node_modules', 'x', 'big.js'), 'dep');
fs.mkdirSync(projAB, { recursive: true });
const dirA = conversation(projA, 'sess-a1', 'First chat', [{ type: 'assistant', cwd: projA, note: `${projAB} stays` }]);
fs.mkdirSync(path.join(dirA, 'sess-a1', 'subagents'), { recursive: true });
fs.writeFileSync(path.join(dirA, 'sess-a1', 'subagents', 's.jsonl'), '{}\n');
conversation(projA, 'sess-a2', null);
conversation(projAB, 'sess-b1', 'Other');
conversation(path.join(tmp, 'Claude-Data', 'scratch-workspaces', 'acc', 'org', 'scratch-2026-01-01-abcdef'), 'sess-s1', 'Scratch');

test('projects are grouped by folder, newest first, scratch last', () => {
  // A scratch folder named differently by another app version is still "No folder".
  conversation(path.join(tmp, 'Claude-Data', 'scratch-workspaces', 'acc', 'org', 'quiet-river'), 'sess-s2', 'Other scratch');
  const l = projects.list();
  assert.deepStrictEqual(l.map(p => p.name).sort(), ['Alpha', 'Alpha Beta', 'No folder'].sort());
  assert.strictEqual(l[l.length - 1].name, 'No folder');
  assert.strictEqual(l[l.length - 1].sessions.length, 2);
  const a = l.find(p => p.name === 'Alpha');
  assert.strictEqual(a.sessions.length, 2);
  assert.ok(a.sessions.some(s => s.title === 'First chat'));
  assert.ok(a.sessions.some(s => /^work in/.test(s.title))); // untitled: first prompt
});

let pkg;
test('copy makes a package without dependency folders', async () => {
  const out = path.join(tmp, 'ssd'); fs.mkdirSync(out);
  pkg = await projects.exportProject(projA, out, { version: '0.1.0' });
  assert.strictEqual(path.basename(pkg), 'Alpha.claude-project');
  assert.strictEqual(fs.readFileSync(path.join(pkg, 'project', 'src', 'a.txt'), 'utf8'), 'A');
  assert.ok(!fs.existsSync(path.join(pkg, 'project', 'node_modules')));
  assert.ok(fs.existsSync(path.join(pkg, 'conversations', 'sess-a1.jsonl')));
  assert.ok(fs.existsSync(path.join(pkg, 'conversations', 'sess-a1', 'subagents', 's.jsonl')));
  const m = JSON.parse(fs.readFileSync(path.join(pkg, 'project.json'), 'utf8'));
  assert.strictEqual(m.originalPath, projA);
  assert.strictEqual(m.sessions.length, 2);
  const again = await projects.exportProject(projA, out, { includeDependencies: true });
  assert.strictEqual(path.basename(again), 'Alpha (2).claude-project');
  assert.ok(fs.existsSync(path.join(again, 'project', 'node_modules', 'x', 'big.js')));
});

test('add unpacks it elsewhere and points the conversations at the new folder', async () => {
  // As if on another PC: the originals are not there.
  fs.rmSync(dirA, { recursive: true });
  const dest = path.join(tmp, 'laptop'); fs.mkdirSync(dest);
  const r = await projects.importProject(pkg, dest);
  const target = path.join(dest, 'Alpha');
  assert.strictEqual(r.path, target);
  assert.strictEqual(r.sessions.length, 2);
  assert.strictEqual(fs.readFileSync(path.join(target, 'src', 'a.txt'), 'utf8'), 'A');
  const text = fs.readFileSync(path.join(claudeDir, 'projects', slug(target), 'sess-a1.jsonl'), 'utf8');
  const lines = text.trim().split('\n').map(l => JSON.parse(l));
  assert.strictEqual(lines[0].cwd, target);
  assert.strictEqual(lines[0].message.content, `work in ${target}\\src please`);
  assert.strictEqual(lines[2].note, `${projAB} stays`); // a folder that only shares a prefix is not touched
  assert.ok(fs.existsSync(path.join(claudeDir, 'projects', slug(target), 'sess-a1', 'subagents', 's.jsonl')));
  assert.ok(projects.list().some(p => p.path === target && p.sessions.length === 2));
  await assert.rejects(projects.importProject(pkg, dest), /already exists/);
});

test('delete removes the folder and its conversations, never through links', () => {
  const target = path.join(tmp, 'laptop', 'Alpha');
  const outside = path.join(tmp, 'outside'); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'keep.txt'), 'k');
  fs.symlinkSync(outside, path.join(target, 'linked'), 'junction');
  const r = projects.deleteProject(target);
  assert.deepStrictEqual([r.folder, r.sessions], [true, 2]);
  assert.ok(!fs.existsSync(target));
  assert.ok(!fs.existsSync(path.join(claudeDir, 'projects', slug(target))));
  assert.strictEqual(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'k');
  assert.ok(projects.list().some(p => p.name === 'Alpha Beta')); // others untouched
});

test('delete refuses drives, the user folder and Claude folders', () => {
  assert.throws(() => projects.deleteProject(path.parse(tmp).root), /drive/);
  assert.throws(() => projects.deleteProject(process.env.USERPROFILE), /user folder/);
  assert.throws(() => projects.deleteProject(path.join(claudeDir, 'projects')), /Claude folder/);
});

test("Claude's project data moves, leaves a link, and moves back", async () => {
  const keep = path.join(claudeDir, 'settings.json'); fs.writeFileSync(keep, '{"a":1}');
  const to = path.join(tmp, 'D', 'claude-data');
  assert.match(claudehome.checkTarget(path.join(claudeDir, 'sub')), /inside/);
  const r = await claudehome.move(to);
  assert.strictEqual(r.old, null); // same drive: renamed, nothing left behind
  const i = claudehome.info();
  assert.ok(i.moved);
  assert.strictEqual(fs.realpathSync(i.real), fs.realpathSync(to));
  assert.strictEqual(fs.readFileSync(keep, 'utf8'), '{"a":1}'); // through the link
  await claudehome.move(null);
  assert.ok(!claudehome.info().moved);
  assert.strictEqual(fs.readFileSync(keep, 'utf8'), '{"a":1}');
  assert.ok(!fs.existsSync(to));
});

test('a move to another drive copies, keeps the old copy, and remaps inner links', async () => {
  const inner = path.join(claudeDir, 'projects', 'linked-dir');
  fs.symlinkSync(path.join(claudeDir, 'projects', slug(projAB)), inner, 'junction');
  const to = path.join(tmp, 'E', 'claude-data');
  const real = fs.renameSync;
  fs.renameSync = (a, b) => { if (a === claudeDir && b === to) { const e = new Error('cross-device'); e.code = 'EXDEV'; throw e; } return real(a, b); };
  let r;
  try { r = await claudehome.move(to); } finally { fs.renameSync = real; }
  assert.match(path.basename(r.old), /^\.claude\.old-/);
  assert.ok(fs.existsSync(path.join(r.old, 'settings.json')));
  assert.ok(claudehome.info().moved);
  assert.strictEqual(fs.realpathSync(path.join(to, 'projects', 'linked-dir')), fs.realpathSync(path.join(to, 'projects', slug(projAB))));
  claudehome.removeTree(r.old);
  assert.ok(fs.existsSync(path.join(to, 'settings.json')));
});

test('update check compares versions and finds the installer', async () => {
  assert.ok(update.newer('v0.2.0', '0.1.0'));
  assert.ok(!update.newer('v0.1.0', '0.1.0'));
  assert.ok(update.newer('1.10.0', '1.9.9'));
  const fake = async () => ({ ok: true, status: 200, json: async () => ({ tag_name: 'v0.2.0', html_url: 'https://github.com/x/r/releases/tag/v0.2.0', assets: [{ name: 'Claude-Switcher-Setup-0.2.0.exe', browser_download_url: 'https://example.invalid/s.exe', size: 5 }, { name: 'x.blockmap' }] }) });
  const r = await update.check('0.1.0', fake);
  assert.deepStrictEqual([r.latest, r.newer, r.asset.name], ['0.2.0', true, 'Claude-Switcher-Setup-0.2.0.exe']);
  const none = await update.check('0.1.0', async () => ({ ok: false, status: 404 }));
  assert.strictEqual(none.newer, false);
});

test('update check falls back to the release page when the API refuses', async () => {
  const calls = [];
  const fake = async (url) => {
    calls.push(url);
    if (url.startsWith('https://api.github.com/')) return { ok: false, status: 403 };
    return { ok: true, status: 200, url: 'https://github.com/ahmadrifat/claude-switcher/releases/tag/v0.3.0' };
  };
  const r = await update.check('0.2.2', fake);
  assert.deepStrictEqual([r.latest, r.newer, r.asset.name], ['0.3.0', true, 'Claude-Switcher-Setup-0.3.0.exe']);
  assert.strictEqual(r.asset.url, 'https://github.com/ahmadrifat/claude-switcher/releases/download/v0.3.0/Claude-Switcher-Setup-0.3.0.exe');
  const none = await update.check('0.2.2', async u => (u.startsWith('https://api') ? { ok: false, status: 403 } : { ok: true, status: 200, url: 'https://github.com/x/releases' }));
  assert.strictEqual(none.latest, null);
  await assert.rejects(update.check('0.2.2', async () => ({ ok: false, status: 500 })), /500/);
});
