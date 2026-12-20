// Local projects, as Claude Code knows them: every conversation in
// ~/.claude/projects/<folder-slug>/<session>.jsonl records the folder it ran
// in (cwd). Grouping conversations by that folder gives the project list.
//
// A project can be copied into a package to move it to another PC:
//   <name>.claude-project/
//     project.json         what's inside, and where it came from
//     project/             the project folder (dependency folders left out unless asked)
//     conversations/       its Claude conversations (<session>.jsonl, plus each
//                          session's own folder of subagent/tool output)
// "Add project" unpacks one into a folder of your choice and rewrites the
// folder path inside the conversations, so they resume at the new place.
const fs = require('fs');
const os = require('os');
const path = require('path');

const projectsDir = () => path.join(os.homedir(), '.claude', 'projects');
const slug = p => p.replace(/[^a-zA-Z0-9]/g, '-');
const isLink = p => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };
// Scratch ("No folder") sessions: any folder in scratch-workspaces/<account>/<org>/.
const SCRATCH = /[\\/]scratch-workspaces[\\/][^\\/]+[\\/][^\\/]+[\\/][^\\/]+[\\/]?$/i;
const DEPENDENCY_DIRS = new Set(['node_modules', '.venv', 'venv', '__pycache__', '.next', '.nuxt', '.turbo', '.gradle', '.parcel-cache']);
const PACKAGE_SUFFIX = '.claude-project';

function readHead(file, bytes = 256 << 10) {
  try {
    const fd = fs.openSync(file, 'r');
    const b = Buffer.alloc(bytes);
    const n = fs.readSync(fd, b, 0, bytes, 0);
    fs.closeSync(fd);
    return b.slice(0, n).toString();
  } catch { return ''; }
}

// Facts about one conversation from the start of its file.
function sessionInfo(file) {
  let cwd = null, title = null, prompt = null, createdAt = null;
  for (const l of readHead(file).split('\n')) {
    let j; try { j = JSON.parse(l); } catch { continue; }
    if (j.type === 'custom-title' && j.customTitle) title = j.customTitle;
    if (!cwd && j.cwd) cwd = j.cwd;
    if (!createdAt && j.timestamp) createdAt = Date.parse(j.timestamp) || null;
    if (!prompt && j.type === 'user' && !j.isMeta && j.message) {
      const c = j.message.content;
      const t = typeof c === 'string' ? c : Array.isArray(c) ? (c.find(x => x.type === 'text') || {}).text : null;
      if (t && !/^\s*</.test(t)) prompt = t.replace(/\s+/g, ' ').trim().slice(0, 80);
    }
  }
  let mtime = null; try { mtime = fs.statSync(file).mtimeMs; } catch {}
  return { id: path.basename(file, '.jsonl'), file, cwd, title: title || prompt || null, createdAt: createdAt || mtime, lastActivityAt: mtime };
}

// All sessions: [{ id, file, dir (its folder under projects), cwd, title, ... }]
// Folders that are links (made by the switcher for scratch sessions) are
// skipped, so nothing is counted twice.
function sessions() {
  const out = [];
  let dirs = []; try { dirs = fs.readdirSync(projectsDir()); } catch { return out; }
  for (const d of dirs) {
    const dir = path.join(projectsDir(), d);
    if (isLink(dir)) continue;
    let files = []; try { files = fs.readdirSync(dir); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith('.jsonl')) continue;
      const s = sessionInfo(path.join(dir, f));
      if (s.cwd) out.push({ ...s, dir });
    }
  }
  return out;
}

const keyOf = p => path.resolve(p).toLowerCase();

// Projects: [{ path, name, sessions: [...], lastActivityAt, scratch }],
// newest first. Scratch (No folder) sessions are one group, path null.
function list() {
  const by = new Map();
  for (const s of sessions()) {
    const scratch = SCRATCH.test(s.cwd);
    const k = scratch ? '<scratch>' : keyOf(s.cwd);
    let p = by.get(k);
    if (!p) by.set(k, p = { path: scratch ? null : s.cwd, name: scratch ? 'No folder' : path.basename(s.cwd) || s.cwd, scratch, sessions: [], lastActivityAt: 0 });
    p.sessions.push({ id: s.id, title: s.title, lastActivityAt: s.lastActivityAt, createdAt: s.createdAt });
    p.lastActivityAt = Math.max(p.lastActivityAt, s.lastActivityAt || 0);
  }
  const all = [...by.values()];
  for (const p of all) p.sessions.sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0));
  return all.sort((a, b) => (a.scratch - b.scratch) || (b.lastActivityAt - a.lastActivityAt));
}

const sessionsOf = projectPath => sessions().filter(s => !SCRATCH.test(s.cwd) && keyOf(s.cwd) === keyOf(projectPath));

// ------------------------------------------------------------ copy (export)
async function copyFolder(from, to, { skipDeps = true } = {}) {
  await fs.promises.mkdir(to, { recursive: true });
  for (const e of await fs.promises.readdir(from, { withFileTypes: true })) {
    const s = path.join(from, e.name), d = path.join(to, e.name);
    if (isLink(s)) continue; // links point somewhere on this PC only
    if (e.isDirectory()) {
      if (skipDeps && DEPENDENCY_DIRS.has(e.name)) continue;
      await copyFolder(s, d, { skipDeps });
    } else if (e.isFile()) await fs.promises.copyFile(s, d);
  }
}

// A session's files: <id>.jsonl, and its folder <id>/ when there is one.
async function copySession(s, toDir) {
  await fs.promises.mkdir(toDir, { recursive: true });
  await fs.promises.copyFile(s.file, path.join(toDir, `${s.id}.jsonl`));
  const extra = path.join(path.dirname(s.file), s.id);
  if (fs.existsSync(extra) && !isLink(extra)) await copyFolder(extra, path.join(toDir, s.id), { skipDeps: false });
}

// Copy a project into a package inside `destParent`. Returns the package path.
async function exportProject(projectPath, destParent, { includeDependencies = false, version = '' } = {}) {
  if (!fs.existsSync(projectPath)) throw new Error(`${projectPath} does not exist on this PC.`);
  const name = path.basename(projectPath);
  let pkg = path.join(destParent, `${name}${PACKAGE_SUFFIX}`);
  for (let i = 2; fs.existsSync(pkg); i++) pkg = path.join(destParent, `${name} (${i})${PACKAGE_SUFFIX}`);
  const list = sessionsOf(projectPath);
  try {
    await copyFolder(projectPath, path.join(pkg, 'project'), { skipDeps: !includeDependencies });
    for (const s of list) await copySession(s, path.join(pkg, 'conversations'));
    fs.writeFileSync(path.join(pkg, 'project.json'), JSON.stringify({
      format: 'claude-switcher-project', formatVersion: 1, name, originalPath: projectPath,
      exportedAt: new Date().toISOString(), exportedBy: `Claude Switcher ${version}`.trim(),
      includesDependencies: !!includeDependencies,
      sessions: list.map(s => ({ id: s.id, title: s.title, createdAt: s.createdAt, lastActivityAt: s.lastActivityAt })),
    }, null, 2));
  } catch (e) { try { fs.rmSync(pkg, { recursive: true, force: true }); } catch {} throw e; }
  return pkg;
}

// ------------------------------------------------------------ add (import)
function readPackage(pkg) {
  let m; try { m = JSON.parse(fs.readFileSync(path.join(pkg, 'project.json'), 'utf8')); } catch { m = null; }
  if (!m || m.format !== 'claude-switcher-project') throw new Error('That folder is not a project copied by Claude Switcher (no project.json).');
  if (!fs.existsSync(path.join(pkg, 'project'))) throw new Error('The package has no project folder.');
  return m;
}

// Replace a folder path inside conversation text. Paths appear JSON-escaped
// (C:\\a\\b) and occasionally with forward slashes; only whole path segments
// match (C:\a must not change C:\ab or "C:\a b").
function rewritePaths(text, from, to) {
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const forms = [
    [JSON.stringify(from).slice(1, -1), JSON.stringify(to).slice(1, -1)],
    [from.replace(/\\/g, '/'), to.replace(/\\/g, '/')],
  ];
  // Only where the path ends a JSON string or goes on into a subfolder: a
  // following space could be part of a longer folder name ("Alpha Beta").
  for (const [a, b] of forms) text = text.replace(new RegExp(esc(a) + '(?=\\\\|/|"|$)', 'g'), b.replace(/\$/g, '$$$$'));
  return text;
}

// Unpack a package into destParent/<name>. Conversations already on this PC
// (same session id) are left alone. Returns { path, sessions: [records] }.
async function importProject(pkg, destParent) {
  const m = readPackage(pkg);
  const target = path.join(destParent, m.name);
  if (fs.existsSync(target)) throw new Error(`${target} already exists. Choose another folder, or remove it first.`);
  await copyFolder(path.join(pkg, 'project'), target, { skipDeps: false });
  const have = new Set(sessions().map(s => s.id));
  const convDir = path.join(projectsDir(), slug(target));
  const added = [];
  const src = path.join(pkg, 'conversations');
  for (const s of m.sessions || []) {
    const file = path.join(src, `${s.id}.jsonl`);
    if (have.has(s.id) || !fs.existsSync(file)) continue;
    await fs.promises.mkdir(convDir, { recursive: true });
    const text = rewritePaths(await fs.promises.readFile(file, 'utf8'), m.originalPath, target);
    await fs.promises.writeFile(path.join(convDir, `${s.id}.jsonl`), text);
    const extra = path.join(src, s.id);
    if (fs.existsSync(extra)) await copyFolder(extra, path.join(convDir, s.id), { skipDeps: false });
    added.push({ cliSessionId: s.id, cwd: target, title: s.title || m.name, createdAt: s.createdAt, lastActivityAt: s.lastActivityAt });
  }
  return { path: target, sessions: added };
}

// ------------------------------------------------------------ delete
function removeTree(dir) {
  if (isLink(dir)) { try { fs.unlinkSync(dir); } catch { fs.rmdirSync(dir); } return; }
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (isLink(p)) { try { fs.unlinkSync(p); } catch { fs.rmdirSync(p); } continue; }
    if (e.isDirectory()) removeTree(p); else { try { fs.unlinkSync(p); } catch { fs.chmodSync(p, 0o666); fs.unlinkSync(p); } }
  }
  fs.rmdirSync(dir);
}

// Permanently delete a project: its folder and its Claude conversations.
// Links inside are removed as links; what they point to is not touched.
// Returns { folder: bool, sessions: n }.
// Folders that are never deleted as a project, whatever a conversation says.
function unsafeToDelete(p) {
  const r = path.resolve(p);
  const lower = r.toLowerCase();
  if (r === path.parse(r).root) return 'a whole drive';
  const homeDir = os.homedir().toLowerCase();
  const inside = (a, b) => { const rel = path.relative(a, b); return !rel || (!rel.startsWith('..') && !path.isAbsolute(rel)); };
  if (inside(lower, homeDir)) return 'your user folder (or a folder containing it)';
  for (const d of [process.env.WINDIR, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData, path.join(os.homedir(), '.claude'), path.join(os.homedir(), 'AppData')]) {
    if (d && inside(d.toLowerCase(), lower)) return `a system or Claude folder (${d})`;
  }
  return null;
}

function deleteProject(projectPath) {
  const bad = unsafeToDelete(projectPath);
  if (bad) throw new Error(`Not deleting ${projectPath}: it is ${bad}.`);
  const list = sessionsOf(projectPath);
  let folder = false;
  if (fs.existsSync(projectPath)) { removeTree(projectPath); folder = true; }
  for (const s of list) {
    try { fs.unlinkSync(s.file); } catch {}
    const extra = path.join(path.dirname(s.file), s.id);
    if (fs.existsSync(extra)) try { removeTree(extra); } catch {}
    try { if (fs.readdirSync(s.dir).length === 0) fs.rmdirSync(s.dir); } catch {}
  }
  return { folder, sessions: list.length, ids: list.map(s => s.id) };
}

module.exports = { unsafeToDelete, list, sessions, sessionsOf, exportProject, importProject, readPackage, deleteProject, rewritePaths, PACKAGE_SUFFIX, DEPENDENCY_DIRS };
