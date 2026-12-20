// Claude Switcher: keeps several Claude accounts signed in, watches their
// usage, and moves work to the best account before a limit interrupts it.
const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, session, dialog, shell, Notification, powerSaveBlocker } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { Store, readJson, writeJson } = require('./lib/store');
const claude = require('./lib/claude');
const desktop = require('./lib/desktop');
const picker = require('./lib/picker');
const { fetchUsage, fromRateLimit } = require('./lib/usage');
const { Runner, prompts } = require('./lib/runner');

const datadir = require('./lib/datadir');
const claudehome = require('./lib/claudehome');
const projects = require('./lib/projects');
const updater = require('./lib/update');
const ides = require('./lib/ides');
const extension = require('./lib/extension');
const { cleanEnv } = require('./lib/env');
const { forceForeground } = require('./lib/foreground');

// The switcher starts PowerShell, claude.exe and the desktop app; Windows
// finds them through PATH. If PATH is missing or lacks the Windows folders
// (a broken system PATH), add those folders so it keeps working.
if (process.platform === 'win32') {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const need = [`${root}\\System32`, root, `${root}\\System32\\Wbem`, `${root}\\System32\\WindowsPowerShell\\v1.0`];
  const have = (process.env.PATH || '').split(';').filter(Boolean);
  const missing = need.filter(n => !have.some(h => h.replace(/\\+$/, '').toLowerCase() === n.toLowerCase()));
  if (missing.length) process.env.PATH = [...missing, ...have].join(';');
}
// A program that fails to start can leave a broken pipe behind (ENOTCONN,
// EPIPE); that must not take the whole switcher down with an error box.
process.on('uncaughtException', e => {
  if (e && ['ENOTCONN', 'EPIPE', 'ECONNRESET'].includes(e.code)) { console.warn('ignored', e.code, e.message); return; }
  console.error(e);
  try { dialog.showErrorBox('Claude Switcher', `Something went wrong:\n${e && e.stack || e}`); } catch {}
});

app.setName('Claude Switcher');
// Data lives in ~/.claude-switcher (see lib/datadir.js); an older
// %APPDATA%\Claude Multi-Account folder is moved there on first start.
const migrated = datadir.migrate();
app.setPath('userData', datadir.dataDir());
if (!app.requestSingleInstanceLock()) { app.quit(); }
if (migrated.error) {
  app.whenReady().then(() => {
    dialog.showErrorBox('Claude Switcher', `Couldn't move the switcher's data from\n${migrated.from}\nto\n${migrated.to}\n\n${migrated.error}\n\nIt keeps using ${datadir.dataDir()}. Close the desktop windows the switcher opened (and any other copy of the switcher), then try again.`);
  });
}

const UD = () => app.getPath('userData');
// Packaged builds ship the plugin outside the app archive (extraResources), so
// Claude Code can read it from disk.
const PLUGIN_SRC = app.isPackaged ? path.join(process.resourcesPath, 'plugin-marketplace') : path.join(__dirname, 'plugin-marketplace');
const HOOK_SCRIPTS = path.join(PLUGIN_SRC, 'account-handoff', 'scripts');
const DEFAULT_SETTINGS = {
  wrapAtFive: 95, wrapAtWeek: 95, wrapMinutesLeft: 10, excludeAt: 90, pollMin: 3,
  autoContinue: true,   // a desktop/terminal session that hands off continues in the background
  autoOpenDesktop: true, // ...and the desktop app opens as the new account
  keepAwake: true,
  defaultMode: 'auto',
};

let store, runner, tray, win;
const auth = new Map();            // id -> { loggedIn, email, at }
const desktopOpen = new Map();  // id -> 'switcher' | 'main' | null
let mainAccountId = null;          // account signed in to the app's normal window
const lastUsed = {};               // id -> ms
let blocker = null;
const partition = id => `persist:acct-${id}`;
// An older single "Wrap up at" (wrapAt) becomes both the 5-hour and the weekly limit.
const settings = () => {
  const saved = store.data.switcher || {};
  const { wrapAt, ...rest } = { ...DEFAULT_SETTINGS, ...saved };
  return { ...rest, wrapAtFive: saved.wrapAtFive ?? wrapAt ?? DEFAULT_SETTINGS.wrapAtFive, wrapAtWeek: saved.wrapAtWeek ?? wrapAt ?? DEFAULT_SETTINGS.wrapAtWeek };
};
const opts = () => { const s = settings(); return { wrapAtFive: s.wrapAtFive, wrapAtWeek: s.wrapAtWeek, wrapMinutesLeft: s.wrapMinutesLeft, excludeAt: s.excludeAt }; };
const stateFile = () => path.join(UD(), 'switch-state.json');
const label = a => a.email || a.label;

// ---------------------------------------------------------------- usage
function usage(id) { return store.usage.usage[id] || null; }

let saveTimer = null;
function recordUsage(id, patch) {
  const prev = usage(id) || {};
  const u = { ...prev, ...patch };
  if (patch.limited === undefined && typeof patch.fiveHour === 'number' && patch.fiveHour < 100 && !(prev.limitedUntil > Date.now())) { u.limited = false; u.limitedUntil = null; }
  const samples = (prev.samples || []).filter(s => Date.now() - s.at < 3 * 3600000);
  if (typeof u.fiveHour === 'number') samples.push({ at: Date.now(), fiveHour: u.fiveHour, sevenDay: u.sevenDay });
  u.samples = samples.slice(-120);
  store.usage.usage[id] = u;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => store.saveUsage(), 1000);
  syncState();
}

async function refreshUsage(id) {
  const a = store.get(id);
  if (!a) return;
  const r = await fetchUsage(session.fromPartition(partition(id)), partition(id));
  if (r.signedIn === false) { store.update(id, { signedIn: false }); broadcast(); return; }
  if (!r.signedIn) return; // unknown: keep what we had
  const { email, name, plan, signedIn, accountUuid, orgUuid, ...u } = r;
  const patch = { signedIn: true };
  if (email && email !== a.email) patch.email = email;
  if (name) patch.name = name;
  if (plan) patch.plan = plan;
  if (accountUuid) patch.accountUuid = accountUuid;
  if (orgUuid) patch.orgUuid = orgUuid;
  store.update(id, patch);
  recordUsage(id, u);
  broadcast();
}

let refreshing = null;
async function refreshAll(force = false) {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    for (const a of store.accounts) {
      const u = usage(a.id);
      if (!force && u && u.updatedAt && Date.now() - u.updatedAt < 90000) continue;
      try { await refreshUsage(a.id); } catch {}
    }
  })().finally(() => { refreshing = null; });
  return refreshing;
}

async function refreshAuth(a, force) {
  const c = auth.get(a.id);
  if (!force && c && Date.now() - c.at < 10 * 60000) return c;
  const r = await claude.authStatus(UD(), a);
  const v = { loggedIn: !!r.loggedIn, email: r.email || null, plan: r.subscriptionType || null, at: Date.now() };
  auth.set(a.id, v);
  broadcast();
  return v;
}

function accountsForPicker() {
  return store.accounts.map(a => ({ ...a, wrapForced: !!store.usage.forceWrapUp[a.id], codeSignedIn: auth.has(a.id) ? auth.get(a.id).loggedIn : undefined }));
}

// ---------------------------------------------------------------- hook state
const wrapMemo = {};
function syncState() {
  const s = { version: 1, updatedAt: Date.now(), accounts: {}, emails: {} };
  for (const a of store.accounts) {
    const u = usage(a.id);
    const forced = store.usage.forceWrapUp[a.id];
    const w = forced ? { wrap: true, reason: 'wrap-up requested by you' } : picker.needsWrapUp(u, Date.now(), opts(), a);
    const m = wrapMemo[a.id] || (wrapMemo[a.id] = { wrap: false, epoch: 0 });
    if (w.wrap && !m.wrap) m.epoch = Date.now();
    m.wrap = !!w.wrap;
    s.accounts[a.id] = { email: a.email, wrap: !!w.wrap, manual: !!forced, wrapReason: w.reason || null, wrapEpoch: m.epoch };
    for (const e of [a.email, auth.get(a.id)?.email]) if (e) s.emails[e.toLowerCase()] = a.id;
  }
  const prev = readJson(stateFile(), null);
  const same = prev && JSON.stringify({ ...prev, updatedAt: 0 }) === JSON.stringify({ ...s, updatedAt: 0 });
  if (!same) writeJson(stateFile(), s);
}
const wrapState = id => (readJson(stateFile(), { accounts: {} }).accounts || {})[id] || null;

function hookCommands() {
  const node = 'node';
  const q = p => `"${p.replace(/\\/g, '/')}"`;
  return [
    { event: 'PostToolUse', matcher: '*', command: `${node} ${q(path.join(HOOK_SCRIPTS, 'wrapup.js'))}` },
    { event: 'UserPromptSubmit', command: `${node} ${q(path.join(HOOK_SCRIPTS, 'wrapup.js'))}` },
    { event: 'Stop', command: `${node} ${q(path.join(HOOK_SCRIPTS, 'wrapup.js'))}` },
    { event: 'SessionStart', command: `${node} ${q(path.join(HOOK_SCRIPTS, 'resume.js'))}` },
  ];
}
const prepare = a => claude.ensureConfigDir(UD(), a, hookCommands(), stateFile(), store.handoffDir);

// ---------------------------------------------------------------- daytime handoffs
// A desktop or terminal session wrote a handoff: continue it in the
// background on the best account, and open the desktop app as that account.
async function watchHandoffs() {
  const s = settings();
  let files = [];
  try { files = fs.readdirSync(store.handoffDir).filter(f => f.endsWith('.json')); } catch { return; }
  for (const f of files) {
    const p = path.join(store.handoffDir, f);
    const h = readJson(p, null);
    if (!h || h.status !== 'pending' || h.consumedAt || h.actedAt) continue;
    if (runner.tasks.some(t => t.sessionId === h.sessionId && !['done', 'failed', 'stopped'].includes(t.status))) continue; // a task owns it
    let written = false;
    try { written = fs.statSync(path.join(h.cwd, 'HANDOFF.md')).mtimeMs >= h.at - 1000; } catch {}
    const ageMin = (Date.now() - h.at) / 60000;
    if (!written && ageMin < 10) continue; // give the session time to write it
    const from = store.get(h.accountId);
    writeJson(p, { ...h, actedAt: Date.now(), status: 'switched' });
    if (store.usage.forceWrapUp[h.accountId]) { store.setForceWrapUp(h.accountId, false); syncState(); }
    if (!s.autoContinue) { notify('Handoff ready', `${path.basename(h.cwd)}: ${from ? label(from) : 'an account'} wrote HANDOFF.md.`); continue; }
    const t = runner.create({
      cwd: h.cwd, sessionId: h.sessionId, prompt: `(continued from ${h.via === 'claude-desktop' ? 'the desktop app' : 'a terminal'} session)`,
      mode: s.defaultMode, resume: written ? 'handoff' : 'limit', fromAccountId: h.accountId,
      title: `Continue ${path.basename(h.cwd)} (${h.via === 'claude-desktop' ? 'desktop' : 'terminal'} handoff)`,
    });
    if (s.autoOpenDesktop && h.via === 'claude-desktop') {
      const once = () => {
        const tt = runner.get(t.id);
        if (!tt || !tt.accountId) return setTimeout(once, 5000);
        const to = store.get(tt.accountId);
        if (to && !desktopOpen.get(to.id)) openDesktop(to).catch(() => {});
      };
      setTimeout(once, 3000);
    }
  }
}

// ---------------------------------------------------------------- manual wrap-up
// "Wrap up now": only when something on this account is running where the
// switcher is in charge (a task, or a session in its window or terminal that
// is working or was active in the last 2 minutes). Otherwise there is nothing
// to hand off, and a flag would only sit there.
async function setWrapUp(id, on) {
  const a = store.get(id);
  if (!a) return { ok: false, reason: 'Unknown account.' };
  if (on) {
    const task = runner.running().some(t => t.accountId === id);
    const hb = readJson(path.join(UD(), 'activity', `${id}.json`), null);
    const recent = hb && hb.switcher && Date.now() - hb.at < 2 * 60000;
    let working = false;
    if (!task && !recent) {
      const dir = desktop.profileDir(UD(), a).toLowerCase();
      working = (await desktop.sessionActivity()).some(x => x.profile && x.profile.toLowerCase() === dir && x.working > 0);
    }
    if (!task && !recent && !working) return { ok: false, reason: `Nothing is running on ${label(a)} in a switcher window, switcher terminal or task right now, so there is nothing to hand off.` };
  }
  store.setForceWrapUp(id, on); syncState(); broadcast();
  return { ok: true };
}

// A session on this account was told to hand off for the current wrap-up and
// the switcher hasn't continued it yet.
function handoffPending(id) {
  const m = wrapMemo[id];
  if (!m || !m.wrap) return false;
  let files = []; try { files = fs.readdirSync(store.handoffDir); } catch { return false; }
  return files.some(f => { const h = readJson(path.join(store.handoffDir, f), null); return h && h.accountId === id && h.status === 'pending' && h.epoch === m.epoch; });
}

// ---------------------------------------------------------------- desktop app
// Open this account in the desktop app. An account already open anywhere (its
// switcher window, or signed in to the app's normal window) is only brought to
// the front. Otherwise it opens in its own switcher window, after its Code tab
// is filled in with every local session. The normal window is never opened,
// closed or written to by the switcher, except to bring it forward.
async function openDesktop(a) {
  const list = await desktop.instances();
  const where = desktop.whereOpen(UD(), a, list, mainUuid());
  if (where === 'switcher') { await desktop.launch(UD(), a); return { ok: true, shown: 'switcher' }; }
  if (where === 'main') { await desktop.showMain(); return { ok: true, shown: 'main' }; }
  const extra = [...runner.tasks.filter(t => t.sessionId).map(t => ({ cliSessionId: t.sessionId, cwd: t.cwd, title: t.title, createdAt: t.createdAt, lastActivityAt: t.endedAt || t.createdAt })), ...importedSessions()];
  let synced = null;
  try { synced = desktop.syncSessions(UD(), a, store.accounts, extra); } catch (e) { synced = { added: 0, error: e.message }; }
  await desktop.launch(UD(), a);
  setTimeout(pollDesktop, 4000);
  if (synced && synced.added) notify('Desktop app', `Added ${synced.added} session(s) to ${label(a)}'s Code tab.`);
  return { ok: true, synced };
}

// ---------------------------------------------------------------- notifications, tray, window
function notify(title, body) { if (Notification.isSupported()) new Notification({ title, body, silent: false }).show(); }

function trayIcon() {
  const S = 32, buf = Buffer.alloc(S * S * 4);
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const dx = x - 15.5, dy = y - 15.5, d = Math.sqrt(dx * dx + dy * dy), i = (y * S + x) * 4;
    const ang = Math.atan2(dy, dx), ray = Math.abs(Math.sin(ang * 4));
    const on = d < 6 || (d < 15 && ray < 0.28);
    if (on) { buf[i] = 0x57; buf[i + 1] = 0x77; buf[i + 2] = 0xd9; buf[i + 3] = 255; } // BGRA #d97757
  }
  return nativeImage.createFromBitmap(buf, { width: S, height: S }).resize({ width: 16, height: 16 });
}

function fmtUsage(u) { return u && typeof u.fiveHour === 'number' ? `${Math.round(u.fiveHour)}% · ${Math.round(u.sevenDay)}%` : '—'; }

function buildTray() {
  if (!tray) return;
  const ranked = picker.rank(accountsForPicker(), Object.fromEntries(store.accounts.map(a => [a.id, usage(a.id)])), { now: Date.now(), opts: opts(), lastUsedAt: lastUsed });
  const best = ranked.find(r => r.eligible);
  const running = runner.running();
  tray.setToolTip(`Claude Switcher\n${store.accounts.map(a => `${label(a)}: ${fmtUsage(usage(a.id))}`).join('\n')}${running.length ? `\n${running.length} task(s) running` : ''}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Claude Switcher', click: showWindow },
    { type: 'separator' },
    ...store.accounts.map(a => ({
      label: `${label(a)}   ${fmtUsage(usage(a.id))}${best && best.account.id === a.id ? '   ★ best' : ''}`,
      submenu: [
        { label: desktopOpen.get(a.id) ? 'Show in desktop app' : 'Open in desktop app', click: () => openDesktop(a).catch(e => dialog.showErrorBox('Claude Switcher', e.message)) },
        { label: 'Open Claude Code in a terminal', click: async () => { const r = await dialog.showOpenDialog({ properties: ['openDirectory'] }); if (!r.canceled) { prepare(a); claude.launch(UD(), a, { cwd: r.filePaths[0], mode: 'new' }); } } },
        { label: store.usage.forceWrapUp[a.id] ? 'Cancel wrap-up' : 'Wrap up now', click: () => setWrapUp(a.id, !store.usage.forceWrapUp[a.id]).then(r => { if (!r.ok) dialog.showMessageBox({ type: 'info', message: r.reason }); }) },
      ],
    })),
    { type: 'separator' },
    { label: 'New task…', click: () => { showWindow(); win.webContents.send('ui:newTask'); } },
    ...(running.length ? running.map(t => ({ label: `● ${t.title.slice(0, 40)} — ${t.status}`, click: () => { showWindow(); win.webContents.send('ui:task', t.id); } })) : []),
    { type: 'separator' },
    { label: 'Refresh usage', click: () => refreshAll(true) },
    { label: 'Quit', click: () => { app.isQuitting = true; app.quit(); } },
  ]));
}

function showWindow() {
  if (win && !win.isDestroyed()) {
    // Windows won't let a background app take focus; briefly keeping the
    // window on top brings an already-open window to the front anyway.
    if (win.isMinimized()) win.restore();
    win.setAlwaysOnTop(true);
    win.show(); win.focus(); app.focus({ steal: true });
    // When another app has just been used (a VS Code window that started us
    // through the extension, say), Windows still refuses: ask it the way it
    // lets through (lib/foreground.js).
    setTimeout(() => {
      if (win.isDestroyed()) return;
      if (!win.isFocused()) forceForeground(win.getNativeWindowHandle());
      setTimeout(() => { if (!win.isDestroyed()) win.setAlwaysOnTop(false); }, 1500);
    }, 150);
    return;
  }
  win = new BrowserWindow({
    width: 1040, height: 760, minWidth: 820, minHeight: 560, title: 'Claude Switcher', backgroundColor: '#faf9f5', autoHideMenuBar: true,
    icon: path.join(__dirname, "assets", "icon.ico"), webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true },
  });
  win.setMenu(null);
  win.loadFile(path.join(__dirname, 'ui', 'index.html'));
  win.on('close', e => { if (!app.isQuitting) { e.preventDefault(); win.hide(); } });
}

let bTimer = null;
function broadcast() {
  clearTimeout(bTimer);
  bTimer = setTimeout(() => {
    buildTray();
    if (win && !win.isDestroyed()) win.webContents.send('state', publicState());
    const s = settings();
    const busy = runner.running().some(t => t.status === 'running' || t.status === 'waiting-limit');
    if (busy && s.keepAwake && blocker === null) blocker = powerSaveBlocker.start('prevent-app-suspension');
    if ((!busy || !s.keepAwake) && blocker !== null) { powerSaveBlocker.stop(blocker); blocker = null; }
  }, 50);
}

function pluginStatus() {
  const base = readJson(path.join(claude.CLAUDE_HOME, 'settings.json'), {});
  return { enabled: claude.pluginEnabled(base) };
}

function publicState() {
  const usageById = Object.fromEntries(store.accounts.map(a => [a.id, usage(a.id)]));
  const ranked = picker.rank(accountsForPicker(), usageById, { now: Date.now(), opts: opts(), lastUsedAt: lastUsed });
  const activity = {};
  for (const a of store.accounts) activity[a.id] = readJson(path.join(UD(), 'activity', `${a.id}.json`), null);
  return {
    accounts: store.accounts.map(a => {
      const u = usage(a.id), r = ranked.find(x => x.account.id === a.id) || {};
      const { samples, ...uu } = u || {};
      return {
        ...a, usage: u ? { ...uu, burnPerHour: picker.burnRate(samples, Date.now()) } : null,
        auth: auth.get(a.id) || null, desktopOpen: desktopOpen.get(a.id) || null, signedInDesktop: a.id === mainAccountId,
        rank: { eligible: !!r.eligible, score: r.score, reason: r.reason }, wrap: wrapMemo[a.id] ? wrapMemo[a.id].wrap : false,
        forced: !!store.usage.forceWrapUp[a.id], activity: activity[a.id], handoffPending: handoffPending(a.id),
      };
    }),
    best: (ranked.find(r => r.eligible) || {}).account?.id || null,
    tasks: runner.tasks.map(t => ({ ...t, log: t.log.slice(-200) })),
    settings: settings(),
    plugin: pluginStatus(),
    claudeHome: claudeHomeState(),
    ides: ideList(),
    extension: extState,
    ideBusy,
    update: updateState,
    version: app.getVersion(),
    claudeBinary: claude.claudeBinary(),
  };
}

// ---------------------------------------------------------------- accounts
function openSignIn(a) {
  const w = new BrowserWindow({ width: 520, height: 760, title: `Sign in: ${label(a)}`, autoHideMenuBar: true, webPreferences: { partition: partition(a.id), contextIsolation: true } });
  const ses = session.fromPartition(partition(a.id));
  ses.setUserAgent(ses.getUserAgent().replace(/\s?Electron\/\S+/, '').replace(/\s?claude[- ]\w+\/\S+/i, ''));
  w.loadURL('https://claude.ai/login');
  w.webContents.on('did-navigate', (_e, url) => { if (/claude\.ai\/(new|chat|recents|project)/.test(url)) setTimeout(() => refreshUsage(a.id), 1500); });
  w.on('closed', () => refreshUsage(a.id));
}

async function removeAccount(id) {
  const a = store.get(id);
  if (!a) return;
  const { response, checkboxChecked } = await dialog.showMessageBox(win, {
    type: 'warning', buttons: ['Remove', 'Cancel'], defaultId: 1, cancelId: 1,
    message: `Remove ${label(a)}?`,
    detail: 'Signs it out of the switcher and deletes its Claude Code login here. Your projects and session history stay.',
    checkboxLabel: 'Also delete its desktop-app profile folder', checkboxChecked: false,
  });
  if (response !== 0) return;
  await session.fromPartition(partition(id)).clearStorageData();
  claude.removeConfigDir(UD(), id);
  if (checkboxChecked) { const d = desktop.profileDir(UD(), a); if (d) fs.rmSync(d, { recursive: true, force: true }); }
  store.remove(id);
  syncState(); broadcast();
}

function installPlugin() {
  const bin = claude.claudeBinary();
  if (!bin) return Promise.resolve({ ok: false, output: 'Claude Code was not found.' });
  const env = { ...process.env }; delete env.CLAUDE_CONFIG_DIR; delete env.ELECTRON_RUN_AS_NODE; delete env.CLAUDECODE;
  const run = args => new Promise(res => execFile(bin, args, { env, windowsHide: true, timeout: 120000 }, (e, out, err) => res({ ok: !e, out: `${out}${err}` })));
  return (async () => {
    const a = await run(['plugin', 'marketplace', 'add', PLUGIN_SRC]);
    const b = await run(['plugin', 'install', 'account-handoff@claude-switcher']);
    for (const x of store.accounts) prepare(x); // drop the direct hooks now that the plugin covers them
    broadcast();
    return { ok: b.ok, output: (a.out + '\n' + b.out).trim() };
  })();
}

// Start with Windows (in the tray). Only meaningful for the installed app: a
// development copy would register electron.exe itself.
function startupInfo() {
  if (!app.isPackaged) return { supported: false };
  return { supported: true, on: app.getLoginItemSettings({ args: ['--hidden'] }).openAtLogin };
}

// Settings → Data folder → Change: pick a folder, then restart to move the data
// there (it is in use while the switcher runs).
async function moveDataFolder({ toDefault = false } = {}) {
  const cur = datadir.resolve();
  if (cur.source === 'env') return { ok: false, reason: 'The data folder is set by the CLAUDE_SWITCHER_HOME environment variable. Change or remove it there.' };
  if (runner.running().length) return { ok: false, reason: 'Stop the running tasks first.' };
  const open = (await desktop.instances()).filter(i => i.profile && i.profile.toLowerCase().startsWith(UD().toLowerCase()));
  if (open.length) return { ok: false, reason: 'Close the desktop windows the switcher opened first: their profiles are in the data folder.' };
  let target;
  if (toDefault) target = datadir.defaultDir();
  else {
    const r = await dialog.showOpenDialog(win, { title: 'Choose where Claude Switcher keeps its data', properties: ['openDirectory', 'createDirectory'] });
    if (r.canceled) return { ok: false };
    target = datadir.targetFor(r.filePaths[0]);
  }
  const { response } = await dialog.showMessageBox(win, {
    type: 'question', buttons: ['Move and restart', 'Cancel'], defaultId: 0, cancelId: 1,
    message: `Move the switcher's data to\n${target}?`,
    detail: 'Accounts, their Claude Code sign-ins, desktop profiles, tasks and reports move along. The switcher restarts to do it.',
  });
  if (response !== 0) return { ok: false };
  try { datadir.requestMove(target); } catch (e) { return { ok: false, reason: e.message }; }
  app.relaunch(); app.isQuitting = true; app.exit(0);
  return { ok: true };
}

// ---------------------------------------------------------------- Claude's project data (~/.claude)
let claudeHomeBusy = null; // progress text while a move runs
function claudeHomeState() {
  const i = claudehome.info();
  const old = settings().claudeHomeOld;
  return { ...i, old: old && fs.existsSync(old) ? old : null, busy: claudeHomeBusy };
}

async function moveClaudeHome({ toDefault = false } = {}) {
  if (claudeHomeBusy) return { ok: false, reason: 'A move is already running.' };
  if (runner.running().length) return { ok: false, reason: 'Stop the running tasks first.' };
  const running = await claudehome.claudeProcesses();
  if (running.length) return { ok: false, reason: `Close ${running.join(' and ')} first (including windows in the tray): they keep files in this folder open. Then try again.` };
  let to = null;
  if (!toDefault) {
    const r = await dialog.showOpenDialog(win, { title: "Choose where Claude keeps its project data", properties: ['openDirectory', 'createDirectory'] });
    if (r.canceled) return { ok: false };
    const chosen = r.filePaths[0];
    const empty = (() => { try { return fs.readdirSync(chosen).length === 0; } catch { return true; } })();
    to = empty ? chosen : path.join(chosen, '.claude');
    const err = claudehome.checkTarget(to) || await claudehome.checkDrive(to);
    if (err) return { ok: false, reason: err };
  }
  const { response } = await dialog.showMessageBox(win, {
    type: 'question', buttons: ['Move', 'Cancel'], defaultId: 0, cancelId: 1,
    message: toDefault ? `Move Claude's project data back to\n${claudehome.home()}?` : `Move Claude's project data to\n${to}?`,
    detail: toDefault ? 'The link at that place is replaced by the folder itself.'
      : `Conversations, history, plugins and settings move there, and ${claudehome.home()} becomes a link to it, so Claude Code and the desktop app keep working unchanged. Keep Claude closed until it is done.`,
  });
  if (response !== 0) return { ok: false };
  claudeHomeBusy = 'Moving…'; broadcast();
  let n = 0, last = 0;
  try {
    const r = await claudehome.move(to, () => { n++; if (Date.now() - last > 500) { last = Date.now(); claudeHomeBusy = `Moving… ${n} files`; broadcast(); } });
    store.data.switcher = { ...settings(), claudeHomeOld: r.old || null }; store.save();
    return { ok: true, old: r.old };
  } catch (e) {
    return { ok: false, reason: `The move failed, and nothing was changed: ${e.message}` };
  } finally { claudeHomeBusy = null; broadcast(); }
}

async function deleteClaudeHomeOld() {
  const old = settings().claudeHomeOld;
  if (!old || !fs.existsSync(old)) return { ok: true };
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning', buttons: ['Delete', 'Cancel'], defaultId: 1, cancelId: 1,
    message: `Delete the old copy of Claude's project data?\n${old}`, detail: 'This cannot be undone. Do it once Claude works from the new place.',
  });
  if (response !== 0) return { ok: false };
  try { claudehome.removeTree(old); } catch (e) { return { ok: false, reason: e.message }; }
  store.data.switcher = { ...settings(), claudeHomeOld: null }; store.save(); broadcast();
  return { ok: true };
}

// ---------------------------------------------------------------- projects
const importedFile = () => path.join(UD(), 'imported-sessions.json');
const importedSessions = () => readJson(importedFile(), []);

async function copyProject(projectPath) {
  const bad = projects.unsafeToDelete(projectPath);
  if (bad) return { ok: false, reason: `${projectPath} is ${bad}; it can't be copied as a project.` };
  const { response, checkboxChecked } = await dialog.showMessageBox(win, {
    type: 'question', buttons: ['Choose where…', 'Cancel'], defaultId: 0, cancelId: 1,
    message: `Copy ${path.basename(projectPath)} with its Claude conversations`,
    detail: 'Makes a package you can carry to another PC and add there with Add project. The conversations travel along, including anything pasted into them (keys, passwords).',
    checkboxLabel: `Include dependency folders (${[...projects.DEPENDENCY_DIRS].slice(0, 3).join(', ')}…)`, checkboxChecked: false,
  });
  if (response !== 0) return { ok: false };
  const r = await dialog.showOpenDialog(win, { title: 'Where should the copy go?', properties: ['openDirectory', 'createDirectory'] });
  if (r.canceled) return { ok: false };
  try {
    const pkg = await projects.exportProject(projectPath, r.filePaths[0], { includeDependencies: checkboxChecked, version: app.getVersion() });
    shell.showItemInFolder(pkg);
    return { ok: true, path: pkg };
  } catch (e) { return { ok: false, reason: e.message }; }
}

async function addProject() {
  const a = await dialog.showOpenDialog(win, { title: `Choose a copied project (a folder ending in ${projects.PACKAGE_SUFFIX})`, properties: ['openDirectory'] });
  if (a.canceled) return { ok: false };
  let m; try { m = projects.readPackage(a.filePaths[0]); } catch (e) { return { ok: false, reason: e.message }; }
  const b = await dialog.showOpenDialog(win, { title: `Where should ${m.name} go? (a folder named ${m.name} is made inside)`, properties: ['openDirectory', 'createDirectory'] });
  if (b.canceled) return { ok: false };
  try {
    const r = await projects.importProject(a.filePaths[0], b.filePaths[0]);
    const list = importedSessions().filter(x => !r.sessions.some(s => s.cliSessionId === x.cliSessionId));
    writeJson(importedFile(), [...list, ...r.sessions]);
    return { ok: true, path: r.path, sessions: r.sessions.length };
  } catch (e) { return { ok: false, reason: e.message }; }
}

async function deleteProject(projectPath) {
  const bad = projects.unsafeToDelete(projectPath);
  if (bad) return { ok: false, reason: `Not deleting ${projectPath}: it is ${bad}.` };
  if (runner.running().some(t => t.cwd && path.resolve(t.cwd).toLowerCase() === path.resolve(projectPath).toLowerCase())) return { ok: false, reason: 'A task is running in this project. Stop it first.' };
  const n = projects.sessionsOf(projectPath).length;
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning', buttons: ['Delete', 'Cancel'], defaultId: 1, cancelId: 1,
    message: `Delete ${path.basename(projectPath)}?`,
    detail: `This permanently deletes the folder\n${projectPath}\nand its ${n} Claude conversation${n === 1 ? '' : 's'}. It cannot be undone.`,
  });
  if (response !== 0) return { ok: false };
  try {
    const r = projects.deleteProject(projectPath);
    const ids = new Set(r.ids);
    writeJson(importedFile(), importedSessions().filter(x => !ids.has(x.cliSessionId)));
    for (const a of store.accounts) desktop.removeRecords(UD(), a, ids);
    return { ok: true, ...r };
  } catch (e) { return { ok: false, reason: e.message }; }
}

// ---------------------------------------------------------------- editors (Claude extension sign-in)
// Each editor: { id, name, exe, dir, settings }. Its Claude extension uses the
// account whose Claude Code folder its settings point to (see lib/ides.js).
let ideBusy = null; // { ideId, text } while a switch runs
const savedIdes = () => settings().ides || [];
function saveIdes(list) { store.data.switcher = { ...settings(), ides: list }; store.save(); broadcast(); }

function ideAccount(ide) {
  const cur = ides.currentConfigDir(ide.settings);
  if (!cur) return { accountId: null, custom: false };
  const a = store.accounts.find(x => path.resolve(claude.configDirFor(UD(), x.id)).toLowerCase() === path.resolve(cur).toLowerCase());
  return { accountId: a ? a.id : null, custom: !a };
}
const ideList = () => savedIdes().map(i => {
  const missing = !fs.existsSync(i.exe);
  let extVersion = null; try { extVersion = missing ? null : extension.installedVersion(i); } catch {}
  return { ...i, ...ideAccount(i), missing, extVersion, extBusy: extBusy[i.id] || null };
});

// ---------------------------------------------------------------- the editor extension
// Newest release of the Claude Switcher extension (its own GitHub project).
let extState = null;           // { latest: { version, url, asset } | null, checkedAt, error? }
const extBusy = {};            // ideId -> text while installing
async function checkExtension() {
  try { extState = { latest: await extension.latest(), checkedAt: Date.now() }; }
  catch (e) { extState = { ...(extState || {}), error: e.message, checkedAt: Date.now() }; }
  broadcast();
  return extState;
}
async function installExtension(ideId) {
  const ide = savedIdes().find(i => i.id === ideId);
  if (!ide) return { ok: false };
  if (extBusy[ideId]) return { ok: false, reason: 'Already installing.' };
  try {
    if (!extState || !extState.latest || Date.now() - (extState.checkedAt || 0) > 10 * 60000) await checkExtension();
    const rel = extState && extState.latest;
    if (!rel) return { ok: false, reason: `No release of the extension is published yet (${extension.RELEASES}).` };
    extBusy[ideId] = `Installing ${rel.version}…`; broadcast();
    const v = await extension.install(ide, rel, cleanEnv());
    return { ok: true, message: `Claude Switcher extension ${v} is installed in ${ide.name}. If ${ide.name} is open, reload its window (Developer: Reload Window) to use it.` };
  } catch (e) {
    return { ok: false, reason: `Couldn't install the extension in ${ide.name}: ${e.message}` };
  } finally { delete extBusy[ideId]; broadcast(); }
}

async function pickIde(title) {
  const r = await dialog.showOpenDialog(win, {
    title, properties: ['openFile'], filters: [{ name: 'Programs', extensions: ['exe'] }],
    defaultPath: path.join(process.env.LOCALAPPDATA || os.homedir(), 'Programs'),
  });
  if (r.canceled) return null;
  return ides.inspect(r.filePaths[0]);
}

async function addIde() {
  let info; try { info = await pickIde('Choose the editor (its .exe), e.g. Code.exe, Windsurf.exe, Cursor.exe'); } catch (e) { return { ok: false, reason: e.message }; }
  if (!info) return { ok: false };
  if (savedIdes().some(i => i.exe.toLowerCase() === info.exe.toLowerCase())) return { ok: false, reason: `${info.name} is already in the list.` };
  saveIdes([...savedIdes(), { id: Math.random().toString(16).slice(2, 10), ...info }]);
  return { ok: true };
}

async function changeIde(id) {
  const old = savedIdes().find(i => i.id === id); if (!old) return { ok: false };
  let info; try { info = await pickIde(`Where is ${old.name} now?`); } catch (e) { return { ok: false, reason: e.message }; }
  if (!info) return { ok: false };
  saveIdes(savedIdes().map(i => (i.id === id ? { ...i, ...info } : i)));
  return { ok: true };
}

async function removeIde(id) {
  const ide = savedIdes().find(i => i.id === id); if (!ide) return { ok: false };
  const { accountId } = ideAccount(ide);
  const { response } = await dialog.showMessageBox(win, {
    type: 'question', buttons: ['Remove', 'Cancel'], defaultId: 0, cancelId: 1,
    message: `Remove ${ide.name} from the list?`,
    detail: accountId ? `Its Claude extension goes back to your normal Claude sign-in from the next time ${ide.name} starts.` : 'Nothing in the editor changes.',
  });
  if (response !== 0) return { ok: false };
  if (accountId) { try { ides.setConfigDir(ide.settings, null); } catch (e) { return { ok: false, reason: e.message }; } }
  saveIdes(savedIdes().filter(i => i.id !== id));
  return { ok: true };
}

async function ideIcons() {
  const out = {};
  for (const i of savedIdes()) { try { out[i.id] = (await app.getFileIcon(i.exe, { size: 'normal' })).toDataURL(); } catch {} }
  return out;
}

// Sign the editor's Claude extension in to an account (acctId null = the
// normal sign-in). A running editor is closed (after the user saves) and
// started again, since the extension reads the setting when it starts.
async function loginIde(acctId, ideId) {
  if (ideBusy) return { ok: false, reason: 'Another editor is switching. Wait for it to finish.' };
  const ide = savedIdes().find(i => i.id === ideId);
  if (!ide) return { ok: false, reason: 'That editor is no longer in the list.' };
  if (!fs.existsSync(ide.exe)) return { ok: false, reason: `${ide.name} isn't at ${ide.exe} any more. Use Change in Settings › Claude in your editors.` };
  const a = acctId ? store.get(acctId) : null;
  if (acctId && !a) return { ok: false };
  const who = a ? (a.label || a.email || 'this account') : 'your normal Claude sign-in';
  if (a) {
    prepare(a);
    if (!claude.codeSignedIn(UD(), a.id)) {
      const { response } = await dialog.showMessageBox(win, {
        type: 'question', buttons: ['Sign in', 'Cancel'], defaultId: 0, cancelId: 1,
        message: `${who} isn't signed in to Claude Code yet`,
        detail: `${ide.name}'s Claude extension uses the Claude Code sign-in. Sign in now in the browser; ${ide.name} switches once it's done.`,
      });
      if (response !== 0) return { ok: false };
      await claude.authLogin(UD(), a, () => {});
      await refreshAuth(a, true); syncState(); broadcast();
      if (!claude.codeSignedIn(UD(), a.id)) return { ok: false, reason: 'The Claude Code sign-in did not finish.' };
    }
  }
  const target = a ? claude.configDirFor(UD(), a.id) : null;
  const cur = ides.currentConfigDir(ide.settings);
  if ((cur && target && path.resolve(cur).toLowerCase() === path.resolve(target).toLowerCase()) || (!cur && !target)) {
    return { ok: true, message: `${ide.name} already uses ${who}.` };
  }
  const running = await ides.isRunning(ide.exe);
  if (running) {
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning', buttons: ['Done', 'Cancel'], defaultId: 0, cancelId: 1, noLink: true,
      message: `Save all pending work in ${ide.name}, then click Done.`,
      detail: `${ide.name} closes (all its windows) and starts again with its Claude extension signed in as ${who}. Let any Claude reply in it finish first. If a file is still unsaved, ${ide.name} asks you about it.`,
    });
    if (response !== 0) return { ok: false };
  }
  try {
    if (running) {
      ideBusy = { ideId, text: `Closing ${ide.name}…` }; broadcast();
      if (!(await ides.closeGracefully(ide.exe))) return { ok: false, reason: `${ide.name} is still open (it may be asking about unsaved files). Close it yourself, then try again. Nothing was changed.` };
    }
    ideBusy = { ideId, text: 'Switching…' }; broadcast();
    ides.setConfigDir(ide.settings, target);
    if (running) { ideBusy = { ideId, text: `Starting ${ide.name}…` }; broadcast(); ides.start(ide.exe); }
    return { ok: true, message: running ? null : `${ide.name}'s Claude extension uses ${who} from the next time ${ide.name} starts.` };
  } catch (e) {
    return { ok: false, reason: e.message };
  } finally { ideBusy = null; broadcast(); }
}

// ---------------------------------------------------------------- updates
let updateState = null; // last check result, plus download progress
async function checkUpdate() {
  try { updateState = { ...(await updater.check(app.getVersion())), checkedAt: Date.now() }; }
  catch (e) { updateState = { error: e.message, checkedAt: Date.now() }; }
  broadcast();
  return updateState;
}

async function installUpdate() {
  if (!updateState || !updateState.newer) return { ok: false, reason: 'No newer version found.' };
  if (!app.isPackaged || !updateState.asset) { shell.openExternal(updateState.url); return { ok: true, opened: true }; }
  if (runner.running().length) return { ok: false, reason: 'Stop the running tasks first: installing restarts the switcher.' };
  try {
    const file = await updater.download(updateState.asset, fetch, f => { updateState = { ...updateState, progress: f }; broadcast(); });
    const { spawn } = require('child_process');
    spawn(file, [], { detached: true, stdio: 'ignore' }).unref();
    app.isQuitting = true; setTimeout(() => app.exit(0), 500);
    return { ok: true };
  } catch (e) { updateState = { ...updateState, progress: null }; broadcast(); return { ok: false, reason: e.message }; }
}

// ---------------------------------------------------------------- IPC
function setupIpc() {
  ipcMain.handle('state', () => publicState());
  ipcMain.handle('account:add', () => { const a = store.addAccount(); prepare(a); syncState(); broadcast(); openSignIn(a); return a.id; });
  ipcMain.handle('account:signIn', (_e, id) => openSignIn(store.get(id)));
  ipcMain.handle('account:codeSignIn', async (_e, id) => {
    const a = store.get(id); prepare(a);
    const r = await claude.authLogin(UD(), a, out => win && win.webContents.send('codeLogin', { id, out }));
    await refreshAuth(a, true); syncState();
    return r;
  });
  ipcMain.handle('account:update', (_e, id, patch) => {
    const allowed = ['label', 'planWeight', 'tier', 'disabled', 'wrapAt', 'wrapAtFive', 'wrapAtWeek'];
    const clean = Object.fromEntries(Object.entries(patch || {}).filter(([k]) => allowed.includes(k)));
    store.update(id, clean); syncState(); broadcast();
  });
  ipcMain.handle('account:remove', (_e, id) => removeAccount(id));
  ipcMain.handle('account:wrapUp', (_e, id, on) => setWrapUp(id, on));
  ipcMain.handle('desktop:open', (_e, id) => openDesktop(store.get(id)).catch(e => ({ ok: false, reason: e.message })));
  ipcMain.handle('desktop:close', (_e, id) => desktop.close(UD(), store.get(id)).then(() => setTimeout(pollDesktop, 3000)));
  ipcMain.handle('terminal:open', (_e, id, cwd, sessionId) => { const a = store.get(id); prepare(a); claude.launch(UD(), a, { cwd, mode: sessionId ? 'resume' : 'new', sessionId }); });
  ipcMain.handle('usage:refresh', () => refreshAll(true));
  ipcMain.handle('task:create', (_e, input) => runner.create({ ...input, mode: input.mode || settings().defaultMode }).id);
  ipcMain.handle('task:stop', (_e, id) => runner.stop(id));
  ipcMain.handle('task:restart', (_e, id) => runner.start(id));
  ipcMain.handle('task:remove', (_e, id) => runner.remove(id));
  ipcMain.handle('task:report', (_e, id) => shell.openPath(runner.reportPath(id)));
  ipcMain.handle('task:openDesktop', (_e, id, mode) => { const t = runner.get(id); const a = t && store.get(t.accountId); if (a) return openDesktop(a).catch(e => ({ ok: false, reason: e.message })); });
  ipcMain.handle('task:terminal', (_e, id) => { const t = runner.get(id); const a = t && store.get(t.accountId || store.accounts[0].id); if (a && t.sessionId) { prepare(a); claude.launch(UD(), a, { cwd: t.cwd, mode: 'resume', sessionId: t.sessionId }); } });
  ipcMain.handle('pickFolder', async () => { const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] }); return r.canceled ? null : r.filePaths[0]; });
  ipcMain.handle('settings:set', (_e, patch) => { store.data.switcher = { ...settings(), ...patch }; store.save(); syncState(); broadcast(); });
  ipcMain.handle('plugin:install', () => installPlugin());
  ipcMain.handle('data:info', () => ({ ...datadir.resolve(), pointer: datadir.pointerFile(), defaultDir: datadir.defaultDir() }));
  ipcMain.handle('data:open', () => shell.openPath(UD()));
  ipcMain.handle('data:move', (_e, toDefault) => moveDataFolder({ toDefault: !!toDefault }));
  ipcMain.handle('claudeHome:info', () => claudeHomeState());
  ipcMain.handle('claudeHome:open', () => shell.openPath(claudehome.info().real));
  ipcMain.handle('claudeHome:move', (_e, toDefault) => moveClaudeHome({ toDefault: !!toDefault }));
  ipcMain.handle('claudeHome:deleteOld', () => deleteClaudeHomeOld());
  ipcMain.handle('projects:list', () => projects.list().map(p => ({ ...p, protected: p.path ? !!projects.unsafeToDelete(p.path) : true })));
  ipcMain.handle('projects:open', (_e, p) => shell.openPath(p));
  ipcMain.handle('projects:copy', (_e, p) => copyProject(p));
  ipcMain.handle('projects:add', () => addProject());
  ipcMain.handle('projects:delete', (_e, p) => deleteProject(p));
  ipcMain.handle('app:about', () => ({ version: app.getVersion(), packaged: app.isPackaged, repo: `https://github.com/${updater.REPO}`, releases: updater.RELEASES, update: updateState }));
  ipcMain.handle('ides:add', () => addIde());
  ipcMain.handle('ides:change', (_e, id) => changeIde(id));
  ipcMain.handle('ides:remove', (_e, id) => removeIde(id));
  ipcMain.handle('ides:open', (_e, id) => { const i = savedIdes().find(x => x.id === id); if (i) shell.openPath(i.dir); });
  ipcMain.handle('ides:icons', () => ideIcons());
  ipcMain.handle('ext:check', () => checkExtension());
  ipcMain.handle('ext:install', (_e, id) => installExtension(id));
  ipcMain.handle('ide:login', (_e, acctId, ideId) => loginIde(acctId, ideId));
  ipcMain.handle('update:check', () => checkUpdate());
  ipcMain.handle('update:install', () => installUpdate());
  ipcMain.handle('openExternal', (_e, url) => { if (/^https:\/\/github\.com\//.test(url) || url === 'mailto:rifatahmadabdullah@gmail.com') shell.openExternal(url); });
  ipcMain.handle('startup:get', () => startupInfo());
  ipcMain.handle('startup:set', (_e, on) => { app.setLoginItemSettings({ openAtLogin: !!on, args: ['--hidden'] }); return startupInfo(); });
  ipcMain.handle('openPath', (_e, p) => shell.openPath(p));
}

// The account signed in to the app's normal window (only noticed, never changed).
function mainUuid() { return desktop.normalProfileAccount(); }

async function pollDesktop() {
  const uuid = mainUuid();
  const owner = uuid && store.accounts.find(a => a.accountUuid === uuid);
  mainAccountId = owner ? owner.id : null;
  const list = await desktop.instances();
  for (const a of store.accounts) desktopOpen.set(a.id, desktop.whereOpen(UD(), a, list, uuid));
  broadcast();
}

// ---------------------------------------------------------------- boot
app.on('second-instance', showWindow);
app.whenReady().then(async () => {
  store = new Store(UD());
  for (const a of store.accounts) prepare(a);
  runner = new Runner({
    userData: UD(), claude, handoffDir: store.handoffDir,
    accounts: accountsForPicker, usage,
    setLive: (id, info) => { recordUsage(id, fromRateLimit(info)); broadcast(); },
    setLimited: (id, until) => { recordUsage(id, { limited: true, limitedUntil: until || (usage(id) || {}).fiveHourResetsAt || Date.now() + 3600000 }); },
    refreshUsage: () => refreshAll(false),
    authOk: async a => (await refreshAuth(a)).loggedIn,
    prepare, wrapState, opts, lastUsedAt: () => lastUsed, markUsed: id => { lastUsed[id] = Date.now(); },
    notify,
  });
  runner.on('change', broadcast);
  runner.on('switch', ({ from }) => { if (from && store.usage.forceWrapUp[from]) { store.setForceWrapUp(from, false); syncState(); } });
  setupIpc();
  syncState();
  tray = new Tray(trayIcon());
  tray.on('click', showWindow);
  buildTray();
  if (!process.argv.includes('--hidden')) showWindow();
  for (const a of store.accounts) refreshAuth(a).then(syncState);
  refreshAll(true);
  pollDesktop();
  runner.resumeAll();
  setTimeout(checkUpdate, 15000); // quietly, once per start
  setTimeout(checkExtension, 20000);
  setInterval(() => refreshAll(false), settings().pollMin * 60000);
  setInterval(() => syncState(), 30000);
  setInterval(watchHandoffs, 10000);
  setInterval(pollDesktop, 60000);
  setInterval(broadcast, 20000);
});

app.on('window-all-closed', e => { /* stay in the tray */ });
app.on('before-quit', () => { app.isQuitting = true; });
