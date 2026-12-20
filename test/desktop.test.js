const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-'));
process.env.LOCALAPPDATA = path.join(tmp, 'local');
process.env.USERPROFILE = path.join(tmp, 'home');
process.env.HOME = process.env.USERPROFILE;
const desktop = require('../lib/desktop');

const userData = path.join(tmp, 'ud');
const def = path.join(process.env.LOCALAPPDATA, 'Claude-Data', 'claude_test');
const projects = path.join(process.env.USERPROFILE, '.claude', 'projects', 'D--proj');
fs.mkdirSync(projects, { recursive: true });
const rec = (dir, id, cli, extra = {}) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `local_${id}.json`), JSON.stringify({ recordKind: 'ccd', sessionId: `local_${id}`, cliSessionId: cli, cwd: 'D:\\proj', title: `T ${cli}`, createdAt: 1, lastActivityAt: 2, remoteMcpServersConfig: 'SECRET', promptAppendSnapshot: 'email@x', ...extra }));
};
for (const c of ['c1', 'c2', 'c3', 'c5']) fs.writeFileSync(path.join(projects, `${c}.jsonl`), '{}\n');
// normal profile: sessions of account B (2 of them), and one of account A
rec(path.join(def, 'claude-code-sessions', 'acctB', 'orgB'), '11111111-1111-1111-1111-111111111111', 'c1');
rec(path.join(def, 'claude-code-sessions', 'acctB', 'orgB'), '22222222-2222-2222-2222-222222222222', 'c2', { isArchived: true });
rec(path.join(def, 'claude-code-sessions', 'acctB', 'orgB'), '44444444-4444-4444-4444-444444444444', 'c4-no-transcript');
const A = { id: 'A', accountUuid: 'acctA', orgUuid: 'orgA' };
const B = { id: 'B', accountUuid: 'acctB', orgUuid: 'orgB' };
const targetA = path.join(userData, 'desktop-profiles', 'A', 'claude-code-sessions', 'acctA', 'orgA');
rec(targetA, '33333333-3333-3333-3333-333333333333', 'c3', { title: 'mine' });

test('adds missing sessions to a switcher profile in the import shape', () => {
  const r = desktop.syncSessions(userData, A, [A, B], [{ cliSessionId: 'c5', cwd: 'D:\\proj', title: 'Overnight task', createdAt: 5 }]);
  assert.strictEqual(r.added, 3); // c1, c2, c5 (c3 already there, c4 has no transcript)
  const files = fs.readdirSync(targetA).sort();
  assert.strictEqual(files.length, 4);
  const c1 = JSON.parse(fs.readFileSync(path.join(targetA, 'local_11111111-1111-1111-1111-111111111111.json'), 'utf8'));
  assert.strictEqual(c1.importedFrom, 'local-1p-code');
  assert.strictEqual(c1.title, 'T c1');
  assert.strictEqual(c1.remoteMcpServersConfig, undefined); // account-specific fields are not copied
  assert.strictEqual(c1.promptAppendSnapshot, undefined);
  const c2 = JSON.parse(fs.readFileSync(path.join(targetA, 'local_22222222-2222-2222-2222-222222222222.json'), 'utf8'));
  assert.strictEqual(c2.isArchived, true);
  const c5 = files.map(f => JSON.parse(fs.readFileSync(path.join(targetA, f), 'utf8'))).find(x => x.cliSessionId === 'c5');
  assert.strictEqual(c5.importedFrom, 'terminal-cli');
  assert.strictEqual(c5.title, 'Overnight task');
  const mine = JSON.parse(fs.readFileSync(path.join(targetA, 'local_33333333-3333-3333-3333-333333333333.json'), 'utf8'));
  assert.strictEqual(mine.title, 'mine'); // existing record untouched
});

test('second run adds nothing; the normal profile is never written', () => {
  const normal = path.join(def, 'claude-code-sessions', 'acctB', 'orgB');
  const before = fs.readdirSync(normal).map(f => f + fs.readFileSync(path.join(normal, f), 'utf8')).join();
  assert.strictEqual(desktop.syncSessions(userData, A, [A, B]).added, 0);
  // B is signed in to the normal window too, but the switcher opens it in its own profile
  const r = desktop.syncSessions(userData, B, [A, B]);
  assert.ok(r.added >= 3);
  assert.ok(fs.existsSync(path.join(userData, 'desktop-profiles', 'B', 'claude-code-sessions', 'acctB', 'orgB')));
  assert.strictEqual(fs.readdirSync(normal).map(f => f + fs.readFileSync(path.join(normal, f), 'utf8')).join(), before);
});

test('whereOpen: own switcher window, the normal window, or nowhere', () => {
  const own = { pid: 1, profile: path.join(userData, 'desktop-profiles', 'A') };
  const main = { pid: 2, profile: null };
  assert.strictEqual(desktop.whereOpen(userData, A, [own], 'acctB'), 'switcher');
  assert.strictEqual(desktop.whereOpen(userData, B, [own, main], 'acctB'), 'main');
  assert.strictEqual(desktop.whereOpen(userData, B, [own], 'acctB'), null); // signed in there, but that window is closed
  assert.strictEqual(desktop.whereOpen(userData, A, [main], 'acctB'), null);
});

test('terminal sessions are found with their folder and title', () => {
  const dir = path.join(process.env.USERPROFILE, '.claude', 'projects', 'D--term');
  fs.mkdirSync(dir, { recursive: true });
  const lines = [
    { type: 'user', entrypoint: 'cli', cwd: 'D:\\term', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'Fix the   build please' } },
  ];
  fs.writeFileSync(path.join(dir, 't1.jsonl'), lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 't2.jsonl'), JSON.stringify({ type: 'user', entrypoint: 'claude-desktop', cwd: 'D:\\term' }) + '\n');
  const t = desktop.terminalSessions().filter(x => x.cwd === 'D:\\term');
  assert.deepStrictEqual(t.map(x => [x.cliSessionId, x.title]), [['t1', 'Fix the build please']]);
  desktop.syncSessions(userData, A, [A, B]);
  const recs = fs.readdirSync(targetA).map(f => JSON.parse(fs.readFileSync(path.join(targetA, f), 'utf8')));
  const t1 = recs.find(r => r.cliSessionId === 't1');
  assert.strictEqual(t1.importedFrom, 'terminal-cli');
  assert.ok(!recs.some(r => r.cliSessionId === 't2')); // desktop conversations come from desktop records only
});

test('unknown account ids: skipped, nothing written', () => {
  const C = { id: 'C' };
  assert.strictEqual(desktop.syncSessions(userData, C, [A, B, C]).skipped, 'account ids unknown');
  assert.ok(!fs.existsSync(path.join(userData, 'desktop-profiles', 'C')));
});

test('scratch sessions are linked into the profile so they land under "No folder"', () => {
  const scratch = path.join(def, 'scratch-workspaces', 'acctB-0000-long', 'orgB-0000-long', 'scratch-2026-01-01-abcdef');
  fs.mkdirSync(scratch, { recursive: true });
  fs.writeFileSync(path.join(scratch, 'note.txt'), 'hi');
  const slug = p => p.replace(/[^a-zA-Z0-9]/g, '-');
  const projDir = path.join(process.env.USERPROFILE, '.claude', 'projects', slug(scratch));
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, 'c6.jsonl'), '{}\n');
  rec(path.join(def, 'claude-code-sessions', 'acctB', 'orgB'), '66666666-6666-6666-6666-666666666666', 'c6', { cwd: scratch, title: 'Scratch chat' });
  const r = desktop.syncSessions(userData, A, [A, B]);
  assert.strictEqual(r.added, 1);
  const c6 = JSON.parse(fs.readFileSync(path.join(targetA, 'local_66666666-6666-6666-6666-666666666666.json'), 'utf8'));
  const own = path.join(userData, 'desktop-profiles', 'A', 'scratch-workspaces');
  assert.strictEqual(c6.cwd, path.join(own, 'acctB-00', 'orgB-000', 'scratch-2026-01-01-abcdef'));
  assert.strictEqual(c6.originCwd, c6.cwd);
  assert.strictEqual(fs.readFileSync(path.join(c6.cwd, 'note.txt'), 'utf8'), 'hi'); // the link reaches the real folder
  assert.ok(fs.existsSync(path.join(process.env.USERPROFILE, '.claude', 'projects', slug(c6.cwd), 'c6.jsonl')));
  assert.ok(fs.existsSync(scratch)); // nothing moved
});

test('records written before the fix get relinked on the next sync', () => {
  const file = path.join(targetA, 'local_66666666-6666-6666-6666-666666666666.json');
  const old = JSON.parse(fs.readFileSync(file, 'utf8'));
  const scratch = path.join(def, 'scratch-workspaces', 'acctB-0000-long', 'orgB-0000-long', 'scratch-2026-01-01-abcdef');
  fs.writeFileSync(file, JSON.stringify({ ...old, cwd: scratch, originCwd: scratch }));
  const r = desktop.syncSessions(userData, A, [A, B]);
  assert.strictEqual(r.relinked, 1);
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).cwd, old.cwd);
});

test('reads --user-data-dir with spaces, however Windows quoted it', () => {
  assert.strictEqual(desktop.userDataArg('"C:\\x\\claude.exe" "--user-data-dir=C:\\a b\\p"'), 'C:\\a b\\p');
  assert.strictEqual(desktop.userDataArg('claude.exe --user-data-dir="C:\\a b\\p" --x'), 'C:\\a b\\p');
  assert.strictEqual(desktop.userDataArg('claude.exe --user-data-dir=C:\\ab\\p --x'), 'C:\\ab\\p');
  assert.strictEqual(desktop.userDataArg('claude.exe'), null);
});

test('a scratch record whose link vanished (data moved) is relinked to the real folder', () => {
  const file = path.join(targetA, 'local_66666666-6666-6666-6666-666666666666.json');
  const r = JSON.parse(fs.readFileSync(file, 'utf8'));
  const gone = path.join(tmp, 'old-data', 'desktop-profiles', 'A', 'scratch-workspaces', 'acctB-00', 'orgB-000', 'scratch-2026-01-01-abcdef');
  fs.writeFileSync(file, JSON.stringify({ ...r, cwd: gone, originCwd: gone }));
  assert.strictEqual(desktop.syncSessions(userData, A, [A, B]).relinked, 1);
  const now = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(now.cwd, r.cwd);
  assert.strictEqual(fs.readFileSync(path.join(now.cwd, 'note.txt'), 'utf8'), 'hi');
});

test('a scratch session whose folder is gone still lands under "No folder"', () => {
  const gone = path.join(def, 'scratch-workspaces', 'acctB-0000-long', 'orgB-0000-long', 'scratch-2026-02-02-d15b2b');
  const slug = p => p.replace(/[^a-zA-Z0-9]/g, '-');
  const projDir = path.join(process.env.USERPROFILE, '.claude', 'projects', slug(gone));
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, 'c7.jsonl'), '{}\n');
  rec(path.join(def, 'claude-code-sessions', 'acctB', 'orgB'), '77777777-7777-7777-7777-777777777777', 'c7', { cwd: gone, title: 'Barber shop form' });
  desktop.syncSessions(userData, A, [A, B]);
  const c7 = JSON.parse(fs.readFileSync(path.join(targetA, 'local_77777777-7777-7777-7777-777777777777.json'), 'utf8'));
  const own = path.join(userData, 'desktop-profiles', 'A', 'scratch-workspaces');
  assert.ok(c7.cwd.startsWith(own + path.sep), c7.cwd);
  assert.ok(fs.statSync(c7.cwd).isDirectory());
  assert.ok(fs.existsSync(path.join(process.env.USERPROFILE, '.claude', 'projects', slug(c7.cwd), 'c7.jsonl'))); // resumable
});

test('scratch folders in other layouts are recognised', () => {
  assert.deepStrictEqual(desktop.scratchParts('C:\\x\\scratch-workspaces\\acct\\org\\scratch-1'), { a: 'acct', o: 'org', name: 'scratch-1' });
  assert.deepStrictEqual(desktop.scratchParts('C:\\x\\scratch-workspaces\\org\\s2'), { a: 'other', o: 'org', name: 's2' });
  assert.deepStrictEqual(desktop.scratchParts('C:\\x\\scratch-workspaces\\s3'), { a: 'other', o: 'other', name: 's3' });
  assert.strictEqual(desktop.scratchParts('D:\\proj'), null);
});
