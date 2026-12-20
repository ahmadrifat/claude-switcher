// Opens the official Claude desktop app as a given account, in a profile of
// the switcher's own (--user-data-dir). The app's normal profile, the window
// the Start menu opens, is left exactly as the official app keeps it: the
// switcher never writes there and never opens or closes it, it only notices
// which account is signed in there and brings that window forward on request.
// Before a switcher window opens, its Code tab session list is filled in from
// every profile, switcher task and terminal session, so every local project
// shows up on every account.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const { cleanEnv } = require('./env');

let exeCache = null;
function ps(script) {
  return new Promise(res => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 30000, maxBuffer: 8 << 20 },
    (e, out) => res(e ? '' : String(out))));
}

async function desktopExe() {
  if (exeCache && fs.existsSync(exeCache)) return exeCache;
  if (process.platform !== 'win32') return null;
  const loc = (await ps("(Get-AppxPackage -Name Claude | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation")).trim();
  const candidates = [];
  if (loc) candidates.push(path.join(loc, 'app', 'claude.exe'));
  if (process.env.LOCALAPPDATA) candidates.push(path.join(process.env.LOCALAPPDATA, 'AnthropicClaude', 'claude.exe'));
  exeCache = candidates.find(p => fs.existsSync(p)) || null;
  return exeCache;
}

// The app's normal data folder (read only for us).
// The Store (MSIX) app must be started through Windows with its app ID to use
// its normal data: started from its .exe it falls back to an empty folder
// (AppData\Roaming\Claude) and opens a second, signed-out window.
let aumidCache;
async function desktopAumid() {
  if (aumidCache !== undefined) return aumidCache;
  aumidCache = null;
  if (process.platform !== 'win32') return null;
  const fam = (await ps("(Get-AppxPackage -Name Claude | Sort-Object Version -Descending | Select-Object -First 1).PackageFamilyName")).trim();
  if (fam) aumidCache = `${fam}!Claude`;
  return aumidCache;
}

function defaultDataDir() {
  const base = path.join(process.env.LOCALAPPDATA || '', 'Claude-Data');
  try {
    const d = fs.readdirSync(base).find(n => /^claude_/.test(n));
    if (d) return path.join(base, d);
  } catch {}
  const classic = path.join(process.env.APPDATA || '', 'Claude');
  return fs.existsSync(classic) ? classic : null;
}

function profileDir(userData, acct) {
  return path.join(userData, 'desktop-profiles', acct.id);
}
const same = (a, b) => !!a && !!b && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

// The --user-data-dir value from a command line. Windows quotes the whole
// argument when it has a space ("--user-data-dir=C:\a b"), or only the value.
function userDataArg(cmd) {
  const m = String(cmd || '').match(/"--user-data-dir=([^"]+)"|--user-data-dir="([^"]+)"|--user-data-dir=(\S+)/);
  return m ? (m[1] || m[2] || m[3]) : null;
}

// Main (non-helper) desktop processes: [{ pid, profile | null }]
async function instances() {
  if (process.platform !== 'win32') return [];
  const out = await ps("Get-CimInstance Win32_Process -Filter \"Name='claude.exe'\" | Where-Object { ($_.ExecutablePath -like '*\\WindowsApps\\Claude_*' -or $_.ExecutablePath -like '*\\AnthropicClaude\\*') -and $_.CommandLine -notlike '*--type=*' } | ForEach-Object { \"$($_.ProcessId)`t$($_.CommandLine)\" }");
  return out.split(/\r?\n/).filter(Boolean).filter(l => !/--type=/.test(l)).map(l => {
    const [pid, cmd] = l.split('\t');
    const dir = userDataArg(cmd);
    return { pid: Number(pid), profile: dir ? path.resolve(dir) : null };
  });
}

const isFor = (userData, acct, inst) => same(inst.profile, profileDir(userData, acct));

// Where an account is open: 'switcher' (its own window), 'main' (signed in to
// the app's normal window, which is running) or null.
// mainUuid: the account id signed in to the normal profile (normalProfileAccount).
function whereOpen(userData, acct, list, mainUuid) {
  if (list.some(i => isFor(userData, acct, i))) return 'switcher';
  if (mainUuid && acct.accountUuid === mainUuid && list.some(i => !i.profile)) return 'main';
  return null;
}

async function isRunning(userData, acct) {
  return (await instances()).some(i => isFor(userData, acct, i));
}

// Bring the app's normal window forward (or start it), the way the Start menu does.
async function showMain() {
  const exe = await desktopExe();
  const aumid = exe && /\\WindowsApps\\/i.test(exe) && await desktopAumid();
  if (aumid) spawn('explorer.exe', [`shell:AppsFolder\\${aumid}`], { detached: true, stdio: 'ignore' }).unref();
  else if (exe) spawn(exe, [], { detached: true, stdio: 'ignore', env: cleanEnv() }).unref();
  else throw new Error('The Claude desktop app was not found.');
}

// Start (or bring forward) this account's switcher window.
async function launch(userData, acct) {
  const exe = await desktopExe();
  if (!exe) throw new Error('The Claude desktop app was not found.');
  const dir = profileDir(userData, acct);
  fs.mkdirSync(dir, { recursive: true });
  // Start it the way the Start menu would (nothing inherited from whoever
  // started the switcher), plus where Git Bash is for its Code sessions and a
  // mark its Code sessions inherit, so the account-handoff plugin knows it is
  // in a switcher window (limit switching works only there).
  const bash = require('./claude').gitBashPath();
  const env = cleanEnv({ ...(bash ? { CLAUDE_CODE_GIT_BASH_PATH: bash } : {}), CLAUDE_SWITCHER_WINDOW: acct.id });
  spawn(exe, [`--user-data-dir=${dir}`], { detached: true, stdio: 'ignore', env }).unref();
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const wait = ms => new Promise(r => setTimeout(r, ms));
const taskkill = (pid, force) => new Promise(r => execFile('taskkill', ['/PID', String(pid), '/T', ...(force ? ['/F'] : [])], { windowsHide: true }, () => r()));

// Quit an instance: ask politely, then end it if it stays (the app keeps
// running in the tray when its window closes).
async function quit(inst) {
  await taskkill(inst.pid, false);
  for (let i = 0; i < 16 && alive(inst.pid); i++) await wait(500);
  if (alive(inst.pid)) await taskkill(inst.pid, true);
  for (let i = 0; i < 10 && alive(inst.pid); i++) await wait(300);
}

async function close(userData, acct) {
  for (const i of await instances()) if (isFor(userData, acct, i)) await quit(i);
}

// Code sessions running inside each desktop instance, and whether any of them
// is running a tool now: a child process that started well after the session
// did (MCP servers start with it), or clear CPU use. Idle sessions stay alive
// in the background, so mere existence doesn't count. A session waiting on the
// model shows neither; the plugin's heartbeat covers recent tool use. Returns [{ pid, profile, sessions, working }].
async function sessionActivity() {
  if (process.platform !== 'win32') return [];
  const script = `
$all = Get-CimInstance Win32_Process; $by = @{}; foreach ($p in $all) { $by["$($p.ProcessId)"] = $p }
$cc = $all | Where-Object { $_.ExecutablePath -like '*\\claude-code\\*' -and $_.CommandLine -like '*stream-json*' }
$t1 = @{}; foreach ($p in $cc) { $t1["$($p.ProcessId)"] = $p.KernelModeTime + $p.UserModeTime }
Start-Sleep -Milliseconds 2000
$now = @{}; Get-CimInstance Win32_Process | ForEach-Object { $now["$($_.ProcessId)"] = $_ }
$out = foreach ($p in $cc) {
  $cur = $by["$($p.ParentProcessId)"]; $main = $null
  for ($i = 0; $i -lt 6 -and $cur; $i++) { if ($cur.Name -eq 'claude.exe' -and $cur.CommandLine -notlike '*--type=*') { $main = $cur; break }; $cur = $by["$($cur.ParentProcessId)"] }
  $n = $now["$($p.ProcessId)"]; $cpu = if ($n) { ($n.KernelModeTime + $n.UserModeTime - $t1["$($p.ProcessId)"]) / 1e7 } else { 0 }
  $kids = @($all | Where-Object { $_.ParentProcessId -eq $p.ProcessId -and $_.Name -ne 'conhost.exe' -and $_.CreationDate -gt $p.CreationDate.AddSeconds(30) }).Count
  [pscustomobject]@{ pid = $p.ProcessId; main = $(if ($main) { $main.ProcessId } else { 0 }); mainCmd = $(if ($main) { $main.CommandLine } else { '' }); cpu = $cpu; kids = $kids }
}
@($out) | ConvertTo-Json -Compress`;
  let rows = [];
  try { const j = JSON.parse((await ps(script)).trim() || '[]'); rows = Array.isArray(j) ? j : [j]; } catch { return []; }
  const byMain = new Map();
  for (const r of rows) {
    if (!r.main) continue;
    const dir = userDataArg(r.mainCmd);
    const e = byMain.get(r.main) || { pid: r.main, profile: dir ? path.resolve(dir) : null, sessions: 0, working: 0 };
    e.sessions++;
    if (r.kids > 0 || r.cpu > 0.5) e.working++;
    byMain.set(r.main, e);
  }
  return [...byMain.values()];
}

// Which account the app's normal profile is signed in as: the app files each
// Code session under <account id>/<org id>, so the account whose records
// changed most recently is the one using it. Returns that account id or null.
function normalProfileAccount() {
  const root = defaultDataDir();
  if (!root) return null;
  const base = path.join(root, 'claude-code-sessions');
  let best = null;
  let accts = []; try { accts = fs.readdirSync(base); } catch { return null; }
  for (const a of accts) {
    const stack = [path.join(base, a)];
    let newest = 0;
    while (stack.length) {
      const d = stack.pop();
      let entries = []; try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        const f = path.join(d, e.name);
        if (e.isDirectory()) { stack.push(f); continue; }
        try { newest = Math.max(newest, fs.statSync(f).mtimeMs); } catch {}
      }
    }
    if (newest && (!best || newest > best.at)) best = { id: a, at: newest };
  }
  return best ? best.id : null;
}

// ------------------------------------------------------------ session sync
const projectsDir = () => path.join(os.homedir(), '.claude', 'projects');
function transcriptIndex() {
  const set = new Set();
  try {
    for (const d of fs.readdirSync(projectsDir())) {
      let files = []; try { files = fs.readdirSync(path.join(projectsDir(), d)); } catch {}
      for (const f of files) if (f.endsWith('.jsonl')) set.add(f.slice(0, -6));
    }
  } catch {}
  return set;
}

// Scratch ("No folder") sessions live in <data>/scratch-workspaces/<account>/
// <org>/scratch-YYYY-MM-DD-xxxxxx. The app files a session under "No folder"
// only when its folder is inside that window's OWN scratch-workspaces, so a
// session synced from another profile would show as a folder named
// "scratch-…". We link the real folder into this profile's scratch-workspaces
// (a junction: nothing is copied or moved) and point the record at the link.
// The conversation folder in ~/.claude/projects gets a matching junction, so
// it is found from either path.
// A scratch folder is any folder inside a scratch-workspaces folder, in any
// layout: scratch-workspaces/<account>/<org>/<name> (this PC) or fewer levels
// (other app versions). Returns { a, o, name } or null.
function scratchParts(cwd) {
  const parts = String(cwd || '').split(/[\\/]+/).filter(Boolean);
  const i = parts.map(p => p.toLowerCase()).lastIndexOf('scratch-workspaces');
  if (i < 0 || i === parts.length - 1) return null;
  const rest = parts.slice(i + 1);
  const name = rest[rest.length - 1];
  return { a: rest.length >= 3 ? rest[0] : 'other', o: rest.length >= 3 ? rest[1] : (rest.length === 2 ? rest[0] : 'other'), name };
}
const projectSlug = p => p.replace(/[^a-zA-Z0-9]/g, '-');
// The real scratch folder of that name in the app's data (its normal profile
// or a switcher window's), when the recorded path no longer leads to it.
function findScratch(name, roots) {
  for (const root of roots) {
    const base = path.join(root, 'scratch-workspaces');
    const walk = (dir, depth) => {
      let es = []; try { es = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
      for (const e of es) {
        const p = path.join(dir, e.name);
        if (e.name.toLowerCase() === name.toLowerCase()) { try { return fs.realpathSync(p); } catch {} }
        if (depth > 0 && (e.isDirectory() || e.isSymbolicLink())) { const r = walk(p, depth - 1); if (r) return r; }
      }
      return null;
    };
    const r = walk(base, 2);
    if (r) return r;
  }
  return null;
}

function linkScratch(profile, cwd, roots = [defaultDataDir()].filter(Boolean)) {
  const m = scratchParts(cwd);
  if (!m) return null;
  const own = path.join(profile, 'scratch-workspaces');
  if (path.resolve(cwd).toLowerCase().startsWith(path.resolve(own).toLowerCase() + path.sep)) return null; // already its own
  let real; try { real = fs.realpathSync(cwd); } catch { real = findScratch(m.name, roots); }
  const link = path.join(own, m.a.slice(0, 8), m.o.slice(0, 8), m.name);
  try {
    if (!fs.existsSync(link)) {
      fs.mkdirSync(path.dirname(link), { recursive: true });
      // The folder is gone (the app cleans scratch folders up): an empty one
      // keeps the conversation under "No folder"; a scratch session needs no files.
      if (real && !same(real, link)) fs.symlinkSync(real, link, 'junction'); else fs.mkdirSync(link);
    }
    // Its conversations are filed under the folder path they ran in.
    const to = path.join(projectsDir(), projectSlug(link));
    for (const p of [cwd, real].filter(Boolean)) {
      const from = path.join(projectsDir(), projectSlug(p));
      if (!fs.existsSync(to) && fs.existsSync(from) && !same(from, to)) fs.symlinkSync(from, to, 'junction');
    }
  } catch { return null; }
  return link;
}

// Conversations started in a plain terminal (`claude`), which have no desktop
// record: [{ cliSessionId, cwd, title, createdAt, lastActivityAt }].
function terminalSessions() {
  const out = [];
  let dirs = []; try { dirs = fs.readdirSync(projectsDir()); } catch { return out; }
  for (const d of dirs) {
    let files = []; try { files = fs.readdirSync(path.join(projectsDir(), d)); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith('.jsonl')) continue;
      const file = path.join(projectsDir(), d, f);
      let head = '';
      try { const fd = fs.openSync(file, 'r'); const b = Buffer.alloc(256 << 10); head = b.slice(0, fs.readSync(fd, b, 0, b.length, 0)).toString(); fs.closeSync(fd); } catch { continue; }
      let entry = null, cwd = null, title = null, prompt = null, createdAt = null;
      for (const l of head.split('\n')) {
        let j; try { j = JSON.parse(l); } catch { continue; }
        if (j.type === 'custom-title' && j.customTitle) title = j.customTitle;
        if (!entry && j.entrypoint) entry = j.entrypoint;
        if (!cwd && j.cwd) cwd = j.cwd;
        if (!createdAt && j.timestamp) createdAt = Date.parse(j.timestamp) || null;
        if (!prompt && j.type === 'user' && !j.isMeta && j.message) {
          const c = j.message.content;
          const t = typeof c === 'string' ? c : Array.isArray(c) ? (c.find(x => x.type === 'text') || {}).text : null;
          if (t && !/^\s*</.test(t)) prompt = t.replace(/\s+/g, ' ').trim().slice(0, 60);
        }
      }
      if (entry !== 'cli' || !cwd) continue;
      let mtime = null; try { mtime = fs.statSync(file).mtimeMs; } catch {}
      out.push({ cliSessionId: f.slice(0, -6), cwd, title: title || prompt || path.basename(cwd), createdAt: createdAt || mtime, lastActivityAt: mtime || createdAt });
    }
  }
  return out;
}

function readRecords(root) {
  const out = [];
  const base = path.join(root, 'claude-code-sessions');
  let accts = []; try { accts = fs.readdirSync(base); } catch { return out; }
  for (const a of accts) {
    let orgs = []; try { orgs = fs.readdirSync(path.join(base, a)); } catch { continue; }
    for (const o of orgs) {
      const dir = path.join(base, a, o);
      let files = []; try { files = fs.readdirSync(dir); } catch { continue; }
      for (const f of files) {
        if (!/^local_.*\.json$/.test(f)) continue;
        try {
          const r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
          if (r && r.cliSessionId && r.cwd) out.push(r);
        } catch {}
      }
    }
  }
  return out;
}

// Adds to this account's profile a record for every desktop session (from any
// profile) and every switcher task it doesn't have yet. Records use the same
// minimal shape as the app's own "Import Claude Code CLI Sessions"; existing
// records are never changed, and the app's normal profile is never written.
function writeRecord(file, rec) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(rec));
  fs.renameSync(tmp, file);
}

function syncSessions(userData, acct, accounts, extra = []) {
  const dir = profileDir(userData, acct);
  if (!acct.accountUuid || !acct.orgUuid) return { added: 0, skipped: 'account ids unknown' };
  const target = path.join(dir, 'claude-code-sessions', acct.accountUuid, acct.orgUuid);
  fs.mkdirSync(target, { recursive: true });
  const roots = [defaultDataDir(), ...accounts.map(a => profileDir(userData, a))].filter(r => r && fs.existsSync(r));
  const have = new Set();
  let relinked = 0;
  for (const f of fs.readdirSync(target)) {
    if (!/^local_.*\.json$/.test(f)) continue;
    have.add(f.slice(0, -5));
    try {
      const file = path.join(target, f);
      const r = JSON.parse(fs.readFileSync(file, 'utf8'));
      have.add(r.cliSessionId); for (const p of r.priorCliSessionIds || []) have.add(p);
      // A record this switcher wrote earlier (the app's own have no importedFrom)
      // for a scratch session: move it under "No folder" too.
      const link = r.importedFrom && linkScratch(dir, r.cwd, roots);
      if (link) { writeRecord(file, { ...r, cwd: link, originCwd: link }); relinked++; }
    } catch {}
  }
  const best = new Map();
  for (const root of roots) {
    for (const r of readRecords(root)) {
      const prev = best.get(r.cliSessionId);
      if (!prev || (r.lastActivityAt || 0) > (prev.lastActivityAt || 0)) best.set(r.cliSessionId, r);
    }
  }
  for (const e of [...extra, ...terminalSessions()]) if (e.cliSessionId && !best.has(e.cliSessionId)) best.set(e.cliSessionId, { ...e, fromCli: true });
  const transcripts = transcriptIndex();
  let added = 0;
  const now = Date.now();
  for (const r of best.values()) {
    if (have.has(r.cliSessionId) || (r.sessionId && have.has(r.sessionId))) continue;
    if ((r.priorCliSessionIds || []).some(p => have.has(p))) continue;
    if (!transcripts.has(r.cliSessionId)) continue; // nothing to resume
    const sessionId = r.sessionId && /^local_[0-9a-f-]+$/.test(r.sessionId) ? r.sessionId : `local_${crypto.randomUUID()}`;
    const cwd = linkScratch(dir, r.cwd, roots) || r.cwd;
    const rec = {
      recordKind: 'ccd', sessionId, cliSessionId: r.cliSessionId, cwd, originCwd: cwd,
      title: r.title || path.basename(r.cwd), titleSetAtMs: now,
      createdAt: r.createdAt || now, lastActivityAt: r.lastActivityAt || r.createdAt || now, indexedAt: now,
      isArchived: r.isArchived === true,
      importedFrom: r.fromCli ? 'terminal-cli' : 'local-1p-code',
      ...(r.fromCli ? { adoptedFromOtherSurface: true } : {}),
    };
    writeRecord(path.join(target, `${sessionId}.json`), rec);
    have.add(r.cliSessionId); have.add(sessionId);
    added++;
  }
  return { added, relinked };
}

// Remove this account's switcher-profile records for these conversations
// (after a project is deleted). The app's normal profile is never touched.
function removeRecords(userData, acct, cliIds) {
  const base = path.join(profileDir(userData, acct), 'claude-code-sessions');
  let n = 0;
  let accts = []; try { accts = fs.readdirSync(base); } catch { return 0; }
  for (const a of accts) {
    let orgs = []; try { orgs = fs.readdirSync(path.join(base, a)); } catch { continue; }
    for (const o of orgs) {
      const dir = path.join(base, a, o);
      let files = []; try { files = fs.readdirSync(dir); } catch { continue; }
      for (const f of files) {
        if (!/^local_.*\.json$/.test(f)) continue;
        try { const r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); if (cliIds.has(r.cliSessionId)) { fs.unlinkSync(path.join(dir, f)); n++; } } catch {}
      }
    }
  }
  return n;
}

const open = launch;
module.exports = { scratchParts, removeRecords, userDataArg, normalProfileAccount, sessionActivity, desktopExe, defaultDataDir, profileDir, instances, whereOpen, isRunning, showMain, open, launch, close, quit, syncSessions, readRecords, terminalSessions };
