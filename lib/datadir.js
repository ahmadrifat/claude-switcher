// Where Claude Switcher keeps its data. In order:
//   1. CLAUDE_SWITCHER_HOME (environment variable), if set;
//   2. the folder named in ~/.claude-switcher.json ({ "dataDir": "..." }),
//      which Settings → Data folder writes;
//   3. ~/.claude-switcher.
// Not under AppData on purpose: a program started from inside the Claude
// desktop app (a Code session, its terminal) runs in the app's package, and
// Windows quietly redirects its AppData writes into the app's private storage.
// Data there is invisible to a switcher started from the Start menu and is
// wiped with the app. The account-handoff plugin resolves the folder the same
// way (plugin-marketplace/account-handoff/scripts/common.js).
const fs = require('fs');
const os = require('os');
const path = require('path');

const pointerFile = () => path.join(os.homedir(), '.claude-switcher.json');
const defaultDir = () => path.join(os.homedir(), '.claude-switcher');
const readPointer = () => { try { return JSON.parse(fs.readFileSync(pointerFile(), 'utf8')) || {}; } catch { return {}; } };
function writePointer(p) {
  const tmp = `${pointerFile()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(p, null, 2));
  fs.renameSync(tmp, pointerFile());
}

// { dir, source: 'env' | 'pointer' | 'default' }
function resolve() {
  if (process.env.CLAUDE_SWITCHER_HOME) return { dir: path.resolve(process.env.CLAUDE_SWITCHER_HOME), source: 'env' };
  const p = readPointer();
  if (typeof p.dataDir === 'string' && p.dataDir.trim() && path.resolve(p.dataDir).toLowerCase() !== defaultDir().toLowerCase()) return { dir: path.resolve(p.dataDir), source: 'pointer' };
  return { dir: defaultDir(), source: 'default' };
}
const dataDir = () => resolve().dir;

// Earlier versions used %APPDATA%\Claude Multi-Account, which may really be in
// a package's private storage. Real paths first, then the AppData view.
function legacyDirs() {
  const out = [];
  const local = process.env.LOCALAPPDATA;
  if (local) {
    let pk = []; try { pk = fs.readdirSync(path.join(local, 'Packages')); } catch {}
    for (const p of pk) if (/^Claude_/i.test(p)) out.push(path.join(local, 'Packages', p, 'LocalCache', 'Roaming', 'Claude Multi-Account'));
  }
  if (process.env.APPDATA) out.push(path.join(process.env.APPDATA, 'Claude Multi-Account'));
  return out.filter(d => fs.existsSync(path.join(d, 'accounts.json')));
}

// ------------------------------------------------------------ moving the folder
const isLink = p => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };

// Copy a tree, leaving out links (junctions to ~/.claude and to scratch
// folders): the switcher recreates them where they belong.
function copyTree(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const s = path.join(from, e.name), d = path.join(to, e.name);
    if (isLink(s)) continue;
    if (e.isDirectory()) copyTree(s, d);
    else if (e.isFile()) fs.copyFileSync(s, d);
  }
}

// Delete a tree without ever following a link: links are removed as links.
function removeTree(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (isLink(p)) { try { fs.unlinkSync(p); } catch { fs.rmdirSync(p); } continue; }
    if (e.isDirectory()) removeTree(p); else fs.unlinkSync(p);
  }
  fs.rmdirSync(dir);
}

const isEmptyDir = d => { try { return fs.readdirSync(d).length === 0; } catch { return false; } };

// Move the data folder. Same drive: a rename (links and all). Another drive:
// copy without links, then remove the old folder. The target must not exist
// or be empty.
function moveDir(from, to) {
  if (fs.existsSync(to)) {
    if (!isEmptyDir(to)) throw new Error(`${to} is not empty.`);
    fs.rmdirSync(to);
  }
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try { fs.renameSync(from, to); return 'renamed'; } catch (e) { if (e.code !== 'EXDEV') throw e; }
  try { copyTree(from, to); } catch (e) { try { removeTree(to); } catch {} throw e; }
  removeTree(from);
  return 'copied';
}

// Where a chosen folder would put the data: the folder itself when it is empty
// or new, else a "Claude Switcher" folder inside it.
function targetFor(chosen) {
  const c = path.resolve(chosen);
  return !fs.existsSync(c) || isEmptyDir(c) ? c : path.join(c, 'Claude Switcher');
}

// Ask for a move at the next start (the folder is in use while running).
function requestMove(to) {
  const cur = resolve();
  if (cur.source === 'env') throw new Error('The data folder is set by the CLAUDE_SWITCHER_HOME environment variable; change it there.');
  const target = path.resolve(to);
  const rel = path.relative(cur.dir, target);
  if (!rel) throw new Error('That is already the data folder.');
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) throw new Error('The new folder cannot be inside the current data folder.');
  if (fs.existsSync(target) && !isEmptyDir(target)) throw new Error(`${target} is not empty.`);
  writePointer({ ...readPointer(), dataDir: cur.dir, moveTo: target });
  return target;
}

// At startup, before anything opens the data folder:
//  - a move asked for in Settings;
//  - else, once, the folder of an older version.
// Returns { moved: from, to } | { error, from, to } | {}.
function migrate() {
  const p = readPointer();
  if (p.moveTo && !process.env.CLAUDE_SWITCHER_HOME) {
    const from = resolve().dir, to = path.resolve(p.moveTo);
    try {
      if (fs.existsSync(from)) moveDir(from, to); else fs.mkdirSync(to, { recursive: true });
      if (to.toLowerCase() === defaultDir().toLowerCase()) { try { fs.unlinkSync(pointerFile()); } catch {} } // back to the default: nothing to remember
      else writePointer({ dataDir: to });
      return { moved: from, to };
    } catch (e) {
      writePointer({ dataDir: from });
      return { error: e.message, from, to };
    }
  }
  const to = dataDir();
  if (fs.existsSync(to)) return {};
  const from = legacyDirs().sort((a, b) => fs.statSync(path.join(b, 'accounts.json')).mtimeMs - fs.statSync(path.join(a, 'accounts.json')).mtimeMs)[0];
  if (!from) return {};
  try { moveDir(from, to); return { moved: from, to }; } catch (e) { return { error: e.message, from, to }; }
}

module.exports = { dataDir, resolve, defaultDir, pointerFile, legacyDirs, migrate, requestMove, targetFor, moveDir };
