// Claude Code side: one CLAUDE_CONFIG_DIR per account (so each keeps its own
// login), with the project transcripts and other local state linked to the
// shared ~/.claude folders. Any account can therefore --resume any session.
const fs = require('fs');
const { cleanEnv } = require('./env');
const os = require('os');
const path = require('path');
const { spawn, execFile, execFileSync } = require('child_process');
const { readJson, writeJson } = require('./store');

const CLAUDE_HOME = path.join(os.homedir(), '.claude');
const PROJECTS_DIR = path.join(CLAUDE_HOME, 'projects');
const isScratch = cwd => /[\\/]scratch-workspaces([\\/]|$)/i.test(cwd || '');
const SHARED_DIRS = ['projects', 'todos', 'file-history', 'plans', 'agents', 'commands', 'skills', 'plugins'];
const SHARED_FILES = ['CLAUDE.md'];
const HOOK_MARK = 'account-handoff';  // our hook scripts live in a folder with this name

function configDirFor(userData, id) {
  return path.join(userData, 'accounts', id, 'claude-config');
}

// hookPath: [{ event, matcher?, command }] to install when the plugin isn't enabled.
function ensureConfigDir(userData, acct, hookPath, stateFile, handoffDir) {
  const cfg = configDirFor(userData, acct.id);
  fs.mkdirSync(cfg, { recursive: true });
  fs.mkdirSync(PROJECTS_DIR, { recursive: true });

  for (const name of SHARED_DIRS) {
    const target = path.join(CLAUDE_HOME, name);
    const link = path.join(cfg, name);
    if (!fs.existsSync(target)) continue;
    if (lexists(link)) continue;
    try { fs.symlinkSync(target, link, 'junction'); } catch (e) { console.warn('link failed', link, e.message); }
  }
  for (const name of SHARED_FILES) {
    const target = path.join(CLAUDE_HOME, name);
    const link = path.join(cfg, name);
    if (!fs.existsSync(target) || lexists(link)) continue;
    try { fs.linkSync(target, link); } catch { try { fs.copyFileSync(target, link); } catch {} }
  }

  // settings.json: the user's own settings, plus our hooks unless the
  // account-handoff plugin is already enabled there (plugins are shared).
  const base = readJson(path.join(CLAUDE_HOME, 'settings.json'), {});
  const settings = JSON.parse(JSON.stringify(base));
  settings.hooks = settings.hooks || {};
  for (const ev of Object.keys(settings.hooks)) {
    settings.hooks[ev] = (settings.hooks[ev] || []).filter(g => !(g.hooks || []).some(h => /account-handoff|wrapup-hook\.js/.test(String(h.command || ''))));
  }
  if (!pluginEnabled(base)) {
    for (const h of hookPath || []) {
      (settings.hooks[h.event] = settings.hooks[h.event] || []).push({ ...(h.matcher ? { matcher: h.matcher } : {}), hooks: [{ type: 'command', command: h.command, timeout: 15 }] });
    }
  }
  writeJson(path.join(cfg, 'settings.json'), settings);
  writeJson(path.join(cfg, 'multi-account.json'), {
    accountId: acct.id,
    label: acct.label,
    stateFile,
    handoffDir,
  });
  try { syncMcp(cfg); } catch {}
  return cfg;
}

// Remove an account's config dir without ever following the shared links.
function removeConfigDir(userData, id) {
  const cfg = configDirFor(userData, id);
  if (!fs.existsSync(cfg)) return true;
  for (const name of [...SHARED_DIRS, ...SHARED_FILES]) {
    const link = path.join(cfg, name);
    if (!lexists(link)) continue;
    const st = fs.lstatSync(link);
    try {
      if (st.isSymbolicLink()) { try { fs.unlinkSync(link); } catch { fs.rmdirSync(link); } }
      else if (st.isFile()) fs.unlinkSync(link); // hard link or copy: only this name goes
    } catch (e) { console.warn('unlink failed', link, e.message); }
    if (lexists(link) && fs.lstatSync(link).isSymbolicLink()) return false; // refuse: link still there
  }
  fs.rmSync(path.join(userData, 'accounts', id), { recursive: true, force: true });
  return true;
}

function codeSignedIn(userData, id) {
  const cfg = configDirFor(userData, id);
  return fs.existsSync(path.join(cfg, '.credentials.json')) ||
    !!(readJson(path.join(cfg, '.claude.json'), {}).oauthAccount);
}

function codeAccountEmail(userData, id) {
  const o = readJson(path.join(configDirFor(userData, id), '.claude.json'), {}).oauthAccount;
  return o && o.emailAddress || null;
}

function pluginEnabled(settings) {
  return Object.entries(settings.enabledPlugins || {}).some(([k, v]) => v && /^account-handoff@/.test(k));
}

function lexists(p) { try { fs.lstatSync(p); return true; } catch { return false; } }

function readHead(file, bytes = 96 * 1024) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const n = fs.readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n).toString('utf8');
  } finally { fs.closeSync(fd); }
}

// ---------- the official desktop app's data (read-only) ----------
// %LOCALAPPDATA%\Claude-Data\claude_*\ holds the desktop app's bundled
// claude.exe and, per Code session, a metadata file with its title. We only
// ever read these.
const DESKTOP_DATA = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Claude-Data') : null;

function desktopProfiles() {
  if (!DESKTOP_DATA || !fs.existsSync(DESKTOP_DATA)) return [];
  return fs.readdirSync(DESKTOP_DATA).filter(d => d.startsWith('claude_')).map(d => path.join(DESKTOP_DATA, d));
}

let titleCache = { at: 0, map: new Map() };
function desktopSessionIndex() {
  if (Date.now() - titleCache.at < 10000) return titleCache.map;
  const map = new Map();
  const walk = (dir, depth) => {
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && depth < 3) walk(p, depth + 1);
      else if (e.isFile() && /^local_.*\.json$/.test(e.name)) {
        try {
          const o = JSON.parse(fs.readFileSync(p, 'utf8'));
          if (o.cliSessionId) map.set(o.cliSessionId, { title: o.title, cwd: o.cwd, archived: !!o.isArchived, lastActivityAt: o.lastActivityAt, model: o.model });
        } catch {}
      }
    }
  };
  for (const prof of desktopProfiles()) walk(path.join(prof, 'claude-code-sessions'), 0);
  titleCache = { at: Date.now(), map };
  return map;
}

function cmpVersion(a, b) {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
}

let binCache;
function claudeBinary() {
  if (binCache && fs.existsSync(binCache)) return binCache;
  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const found = [];
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const p = execFileSync(cmd, ['claude'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/).map(s => s.trim()).find(s => s && fs.existsSync(s) && (process.platform !== 'win32' || /\.exe$/i.test(s)) && path.resolve(path.dirname(s)) !== path.resolve(process.cwd()));
    if (p) { binCache = p; return p; }
  } catch {}
  for (const prof of desktopProfiles()) {
    const root = path.join(prof, 'claude-code');
    let vers; try { vers = fs.readdirSync(root); } catch { continue; }
    for (const v of vers) {
      let hashes; try { hashes = fs.readdirSync(path.join(root, v)); } catch { continue; }
      for (const h of hashes) {
        const p = path.join(root, v, h, exe);
        if (fs.existsSync(p)) found.push({ v, p });
      }
    }
  }
  const local = path.join(os.homedir(), '.local', 'bin', exe);
  if (fs.existsSync(local)) found.push({ v: '0', p: local });
  found.sort((a, b) => cmpVersion(b.v, a.v));
  binCache = found[0] ? found[0].p : null;
  return binCache;
}
const claudeCliPath = claudeBinary;

const runs = new Map(); // runId -> { proc }

// Claude Code on Windows needs Git Bash. The desktop app tells it where that is;
// a plain child process only finds it in the standard install folders, so look
// it up from git on PATH (e.g. Git installed in a custom folder).
let gitBashCache;
function gitBashPath() {
  if (process.platform !== 'win32') return null;
  if (gitBashCache !== undefined) return gitBashCache;
  gitBashCache = null;
  const roots = [];
  for (const dir of (process.env.PATH || '').split(';').filter(Boolean)) {
    if (!fs.existsSync(path.join(dir, 'git.exe'))) continue;
    let d = dir;
    for (let i = 0; i < 4; i++) { roots.push(d); d = path.dirname(d); }
  }
  roots.push('C:\\Program Files\\Git', 'C:\\Program Files (x86)\\Git', path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Git'));
  for (const r of roots) {
    const b = path.join(r, 'bin', 'bash.exe');
    if (fs.existsSync(b)) { gitBashCache = b; break; }
  }
  return gitBashCache;
}

function childEnv(userData, acct) {
  const env = cleanEnv({ CLAUDE_CONFIG_DIR: configDirFor(userData, acct.id) });
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.CLAUDECODE;
  if (!env.CLAUDE_CODE_GIT_BASH_PATH) { const b = gitBashPath(); if (b) env.CLAUDE_CODE_GIT_BASH_PATH = b; }
  return env;
}

// opts: { cwd, sessionId?, prompt, permissionMode }
// onEvent(ev) gets each stream-json object; onExit({ code, stderr }).
function run(userData, acct, opts, onEvent, onExit) {
  const bin = claudeBinary();
  if (!bin) { onExit({ code: -1, stderr: 'Claude Code was not found. Install it, or install the Claude desktop app.' }); return null; }
  if (opts.cwd && !fs.existsSync(opts.cwd) && isScratch(opts.cwd)) fs.mkdirSync(opts.cwd, { recursive: true }); // desktop scratch folder was cleaned up
  if (!opts.cwd || !fs.existsSync(opts.cwd)) { onExit({ code: -1, stderr: `Folder not found: ${opts.cwd}` }); return null; }
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', opts.permissionMode || 'auto'];
  if (opts.sessionId) args.push('--resume', opts.sessionId);
  if (opts.sessionId && opts.fork) args.push('--fork-session');
  if (opts.model) args.push('--model', opts.model);
  if (opts.effort) args.push('--effort', opts.effort);
  const proc = spawn(bin, args, { cwd: opts.cwd, env: { ...childEnv(userData, acct), ...(opts.env || {}) }, windowsHide: true });
  const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  runs.set(runId, { proc });
  let buf = '', stderr = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      try { onEvent(JSON.parse(line)); } catch {}
    }
  });
  proc.stderr.on('data', d => { stderr += d; if (stderr.length > 20000) stderr = stderr.slice(-20000); });
  proc.on('error', e => { stderr += String(e.message); });
  proc.on('close', code => { runs.delete(runId); onExit({ code, stderr: stderr.trim() }); });
  proc.stdin.end(opts.prompt);
  return runId;
}

function stop(runId) {
  const r = runs.get(runId);
  if (!r) return;
  if (process.platform === 'win32') spawn('taskkill', ['/PID', String(r.proc.pid), '/T', '/F'], { windowsHide: true });
  else r.proc.kill('SIGINT');
}

function authStatus(userData, acct) {
  const bin = claudeBinary();
  if (!bin) return Promise.resolve({ loggedIn: false, error: 'no-binary' });
  return new Promise(resolve => {
    execFile(bin, ['auth', 'status'], { env: childEnv(userData, acct), timeout: 20000, windowsHide: true }, (err, out) => {
      try { resolve(JSON.parse(out)); } catch { resolve({ loggedIn: false, error: String(err && err.message || out).slice(0, 300) }); }
    });
  });
}

// Opens the browser sign-in for this account's Claude Code login.
function authLogin(userData, acct, onOutput) {
  const bin = claudeBinary();
  if (!bin) return Promise.resolve({ ok: false, error: 'Claude Code was not found.' });
  const args = ['auth', 'login', '--claudeai'];
  if (acct.email) args.push('--email', acct.email);
  return new Promise(resolve => {
    const p = spawn(bin, args, { env: childEnv(userData, acct), windowsHide: true });
    let out = '';
    const take = d => { out += d; onOutput && onOutput(String(d)); };
    p.stdout.on('data', take); p.stderr.on('data', take);
    p.on('close', code => resolve({ ok: code === 0, output: out.slice(-2000) }));
    p.on('error', e => resolve({ ok: false, error: e.message }));
  });
}


// ---------- MCP ----------
// Claude Code reads user MCP servers from $CLAUDE_CONFIG_DIR/.claude.json, so each
// account's copy gets the servers from ~/.claude.json and the desktop app's config.
function desktopConfigs() {
  const out = [];
  if (process.env.APPDATA) out.push(path.join(process.env.APPDATA, 'Claude', 'claude_desktop_config.json'));
  for (const p of desktopProfiles()) out.push(path.join(p, 'claude_desktop_config.json'));
  return out;
}

function mcpServers() {
  const servers = {}, sources = {}, projects = {};
  for (const f of desktopConfigs()) {
    const d = readJson(f, {});
    for (const [k, v] of Object.entries(d.mcpServers || {})) { servers[k] = v; sources[k] = 'Claude desktop'; }
  }
  const home = readJson(path.join(os.homedir(), '.claude.json'), {});
  for (const [k, v] of Object.entries(home.mcpServers || {})) { servers[k] = v; sources[k] = 'Claude Code'; }
  const trusted = [];
  for (const [cwd, pj] of Object.entries(home.projects || {})) {
    if (pj && pj.mcpServers && Object.keys(pj.mcpServers).length) projects[cwd] = pj.mcpServers;
    if (pj && pj.hasTrustDialogAccepted) trusted.push(cwd);
  }
  return { servers, sources, projects, trusted };
}

function syncMcp(cfg) {
  const file = path.join(cfg, '.claude.json');
  const metaFile = path.join(cfg, 'multi-account-mcp.json');
  const meta = readJson(metaFile, { user: [], projects: {} });
  const { servers, projects, trusted } = mcpServers();
  const d = readJson(file, {});
  const before = JSON.stringify({ m: d.mcpServers || {}, p: d.projects || {} });
  // Keep servers the account added itself; replace the ones we synced last time.
  const own = Object.fromEntries(Object.entries(d.mcpServers || {}).filter(([k]) => !meta.user.includes(k)));
  d.mcpServers = { ...servers, ...own };
  d.projects = d.projects || {};
  const metaProjects = {};
  for (const [cwd, ms] of Object.entries(projects)) {
    const pj = d.projects[cwd] = d.projects[cwd] || {};
    const prev = (meta.projects || {})[cwd] || [];
    const ownP = Object.fromEntries(Object.entries(pj.mcpServers || {}).filter(([k]) => !prev.includes(k)));
    pj.mcpServers = { ...ms, ...ownP };
    metaProjects[cwd] = Object.keys(ms);
  }
  // Folders already trusted in normal Claude Code stay trusted for every account.
  for (const cwd of trusted) { const pj = d.projects[cwd] = d.projects[cwd] || {}; pj.hasTrustDialogAccepted = true; }
  if (JSON.stringify({ m: d.mcpServers, p: d.projects }) !== before) writeJson(file, d);
  writeJson(metaFile, { user: Object.keys(servers), projects: metaProjects });
}

// `claude mcp list` for this account in this folder: [{ name, target, status, ok }]
function mcpList(userData, acct, cwd) {
  const bin = claudeBinary();
  if (!bin) return Promise.resolve({ servers: [], error: 'Claude Code was not found.' });
  const dir = cwd && fs.existsSync(cwd) ? cwd : os.homedir();
  return new Promise(resolve => {
    execFile(bin, ['mcp', 'list'], { cwd: dir, env: childEnv(userData, acct), timeout: 90000, windowsHide: true, maxBuffer: 4 << 20 }, (err, out) => {
      const servers = [];
      for (const line of String(out || '').split(/\r?\n/)) {
        const m = line.match(/^([^:\s][^:]*?):\s+(.*?)\s+-\s+(\S)\s+(.+)$/);
        if (m) servers.push({ name: m[1], target: m[2], status: m[4].trim(), ok: /connected/i.test(m[4]) && !/fail/i.test(m[4]) });
      }
      resolve({ servers, error: !servers.length && err ? String(err.message).slice(0, 300) : null, sources: mcpServers().sources });
    });
  });
}

// Where Claude Code writes MCP logs for a folder.
function mcpLogDir(cwd) {
  const root = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), '.cache'), 'claude-cli-nodejs', 'Cache');
  if (!cwd) return root;
  const d = path.join(root, cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  return fs.existsSync(d) ? d : root;
}

const psq = s => `'${String(s).replace(/'/g, "''")}'`;
const shq = s => `'${String(s).replace(/'/g, `'\\''`)}'`;

// Opens a terminal running Claude Code as the given account.
// opts: { cwd, sessionId?, mode: 'new'|'continue'|'resume', prompt? }
function launch(userData, acct, opts) {
  const cfg = configDirFor(userData, acct.id);
  const bin = claudeBinary() || 'claude';
  if (opts.cwd && !fs.existsSync(opts.cwd) && isScratch(opts.cwd)) fs.mkdirSync(opts.cwd, { recursive: true });
  const args = [];
  if (opts.mode === 'resume' && opts.sessionId) args.push('--resume', opts.sessionId);
  else if (opts.mode === 'continue') args.push('--continue');
  if (opts.prompt) args.push(opts.prompt);

  const dir = path.join(userData, 'launch');
  fs.mkdirSync(dir, { recursive: true });
  const name = acct.email || acct.label;

  if (process.platform === 'win32') {
    const script = path.join(dir, `launch-${Date.now()}.ps1`);
    fs.writeFileSync(script, '﻿' + [
      `$host.UI.RawUI.WindowTitle = ${psq('Claude Code - ' + name)}`,
      `$env:CLAUDE_CONFIG_DIR = ${psq(cfg)}`,
      `$env:CLAUDE_SWITCHER_WINDOW = ${psq(acct.id)}`,
      `Set-Location -LiteralPath ${psq(opts.cwd)}`,
      `Write-Host ${psq('Claude Code as ' + name + '  (' + opts.cwd + ')')} -ForegroundColor DarkYellow`,
      `& ${psq(bin)} ${args.map(psq).join(' ')}`,
    ].join('\r\n'), 'utf8');
    spawn('cmd.exe', ['/c', `start "" powershell.exe -NoExit -NoProfile -ExecutionPolicy Bypass -File "${script}"`], {
      windowsVerbatimArguments: true, detached: true, stdio: 'ignore',
    }).unref();
  } else {
    const script = path.join(dir, `launch-${Date.now()}.sh`);
    fs.writeFileSync(script, `#!/bin/sh\nexport CLAUDE_CONFIG_DIR=${shq(cfg)}\ncd ${shq(opts.cwd)}\nexec ${shq(bin)} ${args.map(shq).join(' ')}\n`, { mode: 0o755 });
    if (process.platform === 'darwin') spawn('open', ['-a', 'Terminal', script], { detached: true, stdio: 'ignore' }).unref();
    else spawn('x-terminal-emulator', ['-e', script], { detached: true, stdio: 'ignore' }).unref();
  }
}


module.exports = {
  gitBashPath,
  CLAUDE_HOME, PROJECTS_DIR, configDirFor, ensureConfigDir, removeConfigDir, codeSignedIn, codeAccountEmail,
  pluginEnabled, desktopProfiles, desktopSessionIndex, claudeBinary, childEnv, run, stop, authStatus, authLogin, launch,
  mcpServers, syncMcp, mcpList, mcpLogDir,
};
