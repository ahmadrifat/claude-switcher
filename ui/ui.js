/* global sw */
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let S = null;
const openLogs = new Set();
// One action: open the account in its own switcher window, or, when it is
// already open anywhere (its switcher window or the app's normal window),
// bring that window to the front. It is never opened a second time.
function desktopControl(where, { disabled = '' } = {}) {
  if (disabled) return `<button class="small" disabled title="${esc(disabled)}">Open in desktop app</button>`;
  if (where) return `<button class="small" data-act="desktop" title="${where === 'main' ? 'Open in the desktop app you started from the Start menu' : 'Open in its switcher window'}">Show in desktop app</button>`;
  return `<button class="small" data-act="desktop" title="Opens in a window of its own with all your local projects; limit switching works there">Open in desktop app</button>`;
}

function when(ms) {
  if (!ms) return '';
  const d = ms - Date.now(), m = Math.round(Math.abs(d) / 60000);
  const txt = m < 60 ? `${m} min` : m < 48 * 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${Math.round(m / 1440)} days`;
  return d >= 0 ? `resets in ${txt}` : `reset ${txt} ago`;
}
function ago(ms) { if (!ms) return 'never'; const m = Math.round((Date.now() - ms) / 60000); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; }
function meter(name, v, reset) {
  const p = typeof v === 'number' ? v : null;
  const cls = p == null ? '' : p >= 90 ? 'hi' : p >= 70 ? 'mid' : '';
  return `<div class="meter"><div class="lbl"><span>${name}</span><span>${p == null ? '—' : Math.round(p) + '%'} ${reset ? '· ' + when(reset) : ''}</span></div><div class="bar"><i class="${cls}" style="width:${p ?? 0}%"></i></div></div>`;
}

// Sign-ins: a ✓ when done (click to sign in again), a button when missing.
function signInControls(a) {
  const web = a.signedIn !== false, code = !!(a.auth && a.auth.loggedIn);
  const one = (ok, act, name, why) => ok
    ? `<button class="link signed" data-act="${act}" title="Signed in. ${why} Click to sign in again.">${name} ✓</button>`
    : `<button class="small" data-act="${act}" title="${why}">Sign in to ${name}</button>`;
  return `<span class="signins">${one(web, 'signin', 'claude.ai', 'Used to read this account’s usage.')}${one(code, 'code', 'Claude Code', 'Used by tasks, terminals and your editors’ Claude extension.')}</span>`;
}

// Login to IDE: a menu of the editors added in Settings.
let ideMenuFor = null;
let ideIconCache = {};
function ideControl(a) {
  const list = S.ides || [];
  const busy = S.ideBusy;
  const items = list.length ? list.map(i => {
    const on = i.accountId === a.id;
    const icon = ideIconCache[i.id] ? `<img src="${ideIconCache[i.id]}" alt="">` : '<span class="noicon"></span>';
    return `<button data-act="ide" data-ide="${i.id}" ${i.missing ? 'disabled title="Not found; use Change in Settings"' : ''}>
      <span class="ide-item">${icon}<b>${esc(i.name)}</b>${on ? '<span class="ok">✓ signed in</span>' : ''}</span>
      ${busy && busy.ideId === i.id ? `<small>${esc(busy.text)}</small>` : ''}</button>`;
  }).join('') : '<button data-act="ide-settings"><b>Add your editor…</b><small>VS Code, Windsurf, Cursor, Antigravity, Trae, Qoder…</small></button>';
  return `<span class="dd"><button class="small" data-act="ide-menu" title="Sign your editor's Claude extension in to this account">Login to IDE ▾</button>${ideMenuFor === a.id ? `<div class="dd-menu">${items}</div>` : ''}</span>`;
}
document.addEventListener('click', e => { if (ideMenuFor && !e.target.closest('.dd')) { ideMenuFor = null; renderAccounts(); } });

// Hand-off limit choices for one window ('Five' or 'Week') of an account.
// An older single limit (a.wrapAt) shows in both.
function wrapOptions(a, win) {
  const def = (S.settings && S.settings[`wrapAt${win}`]) || 95;
  const v = a[`wrapAt${win}`] ?? a.wrapAt ?? null;
  const vals = [30, 40, 50, 60, 70, 75, 80, 85, 90, 95, 98];
  if (v != null && !vals.includes(v)) vals.push(v), vals.sort((x, y) => x - y);
  return `<option value="">Default (${def}%)</option>` + vals.map(n => `<option value="${n}" ${v === n ? 'selected' : ''}>${n}%</option>`).join('');
}

function renderAccounts() {
  const best = S.accounts.find(a => a.id === S.best);
  $('#best').innerHTML = best
    ? `Next account if a switch happens now: <b>${esc(best.email || best.label)}</b>${best.rank.score ? ` (score ${Math.round(best.rank.score)})` : ''}.`
    : 'No account has room right now. Tasks wait for the earliest reset.';
  $('#accounts').innerHTML = S.accounts.map(a => {
    const u = a.usage || {};
    const pills = [
      a.id === S.best ? '<span class="pill best">★ best next</span>' : '',
      a.wrap ? `<span class="pill wrap" title="${a.forced ? 'Requested by you. The session hands off when its current reply finishes; messages typed into it meanwhile are not sent. The card returns to normal once another account has taken over.' : 'Near the usage limit. Each session on this account hands off at its next tool use or message.'}">${a.forced ? (a.handoffPending ? 'wrapping up · don\'t send messages' : 'wrap-up requested · waiting for the current reply') : 'wrapping up'}</span>` : '',
      a.signedIn === false ? '<span class="pill warn">claude.ai signed out</span>' : '',
      a.auth && !a.auth.loggedIn ? '<span class="pill warn">Claude Code signed out</span>' : '',
      a.signedInDesktop ? '<span class="pill" title="Signed in to the desktop app you open from the Start menu">Logged in to Desktop</span>' : '',
      a.desktopOpen ? `<span class="pill">${a.desktopOpen === 'main' ? 'open in main window' : 'open in switcher window'}</span>` : '',
    ].join(' ');
    const burn = u.burnPerHour ? ` · using ${u.burnPerHour.toFixed(1)}%/h` : '';
    const act = a.activity ? ` · last Claude Code activity ${ago(a.activity.at)} (${esc(a.activity.via)})` : '';
    return `<div class="card" data-id="${a.id}">
      <div class="top"><span class="dot" style="background:${a.color || '#999'}"></span>
        <div><div class="name">${esc(a.email || a.label)}</div><div class="sub">${esc(a.plan || 'plan unknown')} · usage ${u.updatedAt ? ago(u.updatedAt) : 'not read yet'}${burn}${act}</div></div>
        <span class="spacer"></span>${pills}</div>
      <div class="meters">${meter('5-hour', u.fiveHour, u.fiveHourResetsAt)}${meter('Weekly', u.sevenDay, u.sevenDayResetsAt)}</div>
      <div class="actions">
        ${desktopControl(a.desktopOpen)}
        ${ideControl(a)}
        <button class="small" data-act="wrap">${a.forced ? 'Cancel wrap-up' : 'Wrap up now'}</button>
        ${signInControls(a)}
      </div>
      <div class="actions opts">
        <span class="handoff" title="Start handing off when this account's usage reaches these. Defaults are set in Settings › When to hand off.">Hand off at
          <label style="margin:0">5-hour <select data-field="wrapAtFive">${wrapOptions(a, 'Five')}</select></label>
          <label style="margin:0">weekly <select data-field="wrapAtWeek">${wrapOptions(a, 'Week')}</select></label></span>
        <label title="Lower is tried first; empty = by score" style="margin:0">Order <input data-field="tier" type="number" min="1" max="9" value="${a.tier ?? ''}"></label>
        <label style="margin:0" title="Untick to leave this account out of switching"><input data-field="disabled" type="checkbox" ${a.disabled ? '' : 'checked'}> Use</label>
        <span class="spacer"></span>
        <button class="small danger" data-act="remove">Remove</button>
      </div>
      ${a.id !== S.best && a.rank.reason ? `<div class="why">Not picked: ${esc(a.rank.reason)}</div>` : ''}
    </div>`;
  }).join('');
}

function renderTasks() {
  const tasks = S.tasks;
  if (!tasks.length) { $('#tasks').innerHTML = '<div class="empty">No tasks yet.</div>'; return; }
  const name = id => { const a = S.accounts.find(x => x.id === id); return a ? (a.email || a.label) : '—'; };
  $('#tasks').innerHTML = tasks.map(t => {
    const live = !['done', 'failed', 'stopped', 'needs-input'].includes(t.status);
    const meta = [
      esc(t.cwd), `on ${esc(name(t.accountId))}`, `${t.turns} turn(s)`, `${t.switches.length} switch(es)`,
      t.status === 'waiting-limit' && t.nextWakeAt ? `waiting until ${new Date(t.nextWakeAt).toLocaleTimeString()}` : '',
      t.branchName ? `branch ${esc(t.branchName)}` : '',
    ].filter(Boolean).join(' · ');
    return `<div class="task" data-id="${t.id}">
      <div class="top"><span class="title" title="${esc(t.prompt)}">${esc(t.title)}</span><span class="status ${t.status}">${t.status}</span></div>
      <div class="meta">${meta}</div>
      <div class="actions">
        ${live ? '<button class="small" data-act="stop">Stop</button>' : '<button class="small" data-act="restart">Run again</button>'}
        <button class="small" data-act="log">${openLogs.has(t.id) ? 'Hide log' : 'Log'}</button>
        <button class="small" data-act="report">Report</button>
        ${t.sessionId ? desktopControl((S.accounts.find(a => a.id === t.accountId) || {}).desktopOpen, { disabled: live ? 'Stop the task first: it is still working on this session in the background' : '' }) : ''}
        ${t.sessionId ? '<button class="small" data-act="terminal">Open in terminal</button>' : ''}
        <span class="spacer"></span><button class="small danger" data-act="remove">Delete</button>
      </div>
      ${openLogs.has(t.id) ? `<div class="log">${t.log.map(e => `${new Date(e.at).toLocaleTimeString()}  ${esc(e.msg)}`).join('\n')}</div>` : ''}
    </div>`;
  }).join('');
  for (const el of document.querySelectorAll('.log')) el.scrollTop = el.scrollHeight;
}

// What each permission mode means for a session nobody is watching.
const MODE_INFO = {
  auto: 'Recommended. Routine work runs (edits, builds, tests, git); risky actions are blocked. Claude Code decides each step.',
  acceptEdits: 'File edits only. Commands such as builds, tests or git need approval nobody can give, so work stalls.',
  bypassPermissions: 'Everything runs unchecked, anywhere on the PC. Only for projects that are easy to restore (git branch, spare folder).',
  plan: 'Reads and plans only; nothing is changed. The task ends with a plan for you to review.',
};
// Show the explanation for a permissions dropdown's current choice.
function modeInfo(selectId, infoId) {
  const v = $(selectId).value, el = $(infoId);
  el.textContent = MODE_INFO[v] || '';
  el.classList.toggle('risky', v === 'bypassPermissions');
}
const settingsModeInfo = () => modeInfo('#s-defaultMode', '#s-defaultMode-info');
$('#s-defaultMode').addEventListener('change', settingsModeInfo);
$('#t-mode').addEventListener('change', () => modeInfo('#t-mode', '#t-mode-info'));
modeInfo('#t-mode', '#t-mode-info');

function renderSettings() {
  const s = S.settings;
  for (const k of ['wrapAtFive', 'wrapAtWeek', 'wrapMinutesLeft', 'excludeAt', 'pollMin']) { const el = $(`#s-${k}`); if (document.activeElement !== el) el.value = s[k]; }
  for (const k of ['autoContinue', 'autoOpenDesktop', 'keepAwake']) $(`#s-${k}`).checked = !!s[k];
  if (document.activeElement !== $('#s-defaultMode')) $('#s-defaultMode').value = s.defaultMode;
  settingsModeInfo();
  $('#plugin').innerHTML = S.plugin.enabled
    ? '<p>✓ The account-handoff plugin is installed and enabled.</p>'
    : '<button class="primary" id="plugin-install">Install the account-handoff plugin</button>';
}

// App panel: data folder and start with Windows (read once, then on change).
const fail = r => { if (r && !r.ok && r.reason) alert(r.reason); return r; };

// Settings › Switcher data (read on demand: it only changes on a restart).
async function renderApp() {
  const d = await sw.call('data:info');
  $('#data-dir').textContent = d.dir;
  $('#data-move').disabled = d.source === 'env';
  $('#data-note').textContent = d.source === 'env' ? 'Set by the CLAUDE_SWITCHER_HOME environment variable.'
    : d.source === 'pointer' ? 'Chosen in Settings.' : 'The default location.';
  $('#data-default').hidden = d.source !== 'pointer';
  const st = await sw.call('startup:get');
  $('#startup-row').hidden = !st.supported;
  $('#startup').checked = !!st.on;
}
$('#data-open').onclick = () => sw.call('data:open');
$('#data-move').onclick = async () => fail(await sw.call('data:move', false));
$('#data-default').onclick = async () => fail(await sw.call('data:move', true));
$('#startup').onchange = async e => { await sw.call('startup:set', e.target.checked); renderApp(); };
renderApp();

// Settings › Claude in your editors.
let ideIconKey = '';
async function loadIdeIcons() {
  const key = (S.ides || []).map(i => i.id + i.exe).join('|');
  if (key === ideIconKey) return;
  ideIconKey = key;
  ideIconCache = await sw.call('ides:icons');
  renderIdes(); renderAccounts();
}
function renderIdes() {
  const list = S.ides || [];
  const name = id => { const a = S.accounts.find(x => x.id === id); return a ? esc(a.email || a.label) : ''; };
  $('#ides').innerHTML = list.length ? list.map(i => {
    const icon = ideIconCache[i.id] ? `<img src="${ideIconCache[i.id]}" alt="">` : '<span class="noicon"></span>';
    const who = i.accountId ? `Claude extension signed in as <b>${name(i.accountId)}</b> · <button class="link" data-act="normal">Use my normal sign-in</button>`
      : i.custom ? 'Claude extension uses a custom Claude folder (set outside the switcher)' : 'Claude extension uses your normal sign-in';
    const busy = S.ideBusy && S.ideBusy.ideId === i.id ? ` · ${esc(S.ideBusy.text)}` : '';
    const rel = S.extension && S.extension.latest;
    const have = i.extVersion;
    const upd = rel && (!have || newerVer(rel.version, have));
    const ext = i.missing ? '' : `<div class="hint ext">Claude Switcher extension: ${have ? `<b>${esc(have)}</b> installed` : 'not installed'}${
      i.extBusy ? ` · ${esc(i.extBusy)}` : upd ? ` · <b>${esc(rel.version)}</b> available <button class="link" data-act="ext">${have ? 'Update' : 'Install'}</button>` : have && rel ? ' · up to date' : ''}</div>`;
    return `<div class="ide" data-id="${i.id}">
      <div class="ide-name">${icon}<b>${esc(i.name)}</b></div>
      <div class="ide-loc"><code title="${esc(i.dir)}">${esc(i.dir)}</code><div class="hint">${i.missing ? '<span class="risky">Not found here any more. Use Change.</span>' : who}${busy}</div>${ext}</div>
      <div class="acts"><button class="small" data-act="open">Open</button><button class="small" data-act="change">Change</button><button class="small danger" data-act="remove">Delete</button></div>
    </div>`;
  }).join('') : '<p class="hint">No editors added yet.</p>';
}
$('#ide-add').onclick = async () => fail(await sw.call('ides:add'));
$('#ext-page').onclick = () => sw.call('openExternal', 'https://github.com/ahmadrifat/claude-switcher-extension/releases');
$('#ext-check').onclick = async () => { $('#ext-status').textContent = 'Checking…'; await sw.call('ext:check'); };
const newerVer = (a, b) => { const p = v => String(v || '').replace(/^v/i, '').split('-')[0].split('.').map(n => parseInt(n, 10) || 0); const x = p(a), y = p(b); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return false; };
function renderExtStatus() {
  const e = S.extension;
  $('#ext-status').textContent = !e ? '' : e.error ? `Couldn't check: ${e.error}` : e.latest ? `Latest extension: ${e.latest.version}` : 'No extension release published yet.';
}
$('#ides').addEventListener('click', async e => {
  const b = e.target.closest('button[data-act]'); if (!b) return;
  const id = b.closest('.ide').dataset.id, act = b.dataset.act;
  if (act === 'open') return sw.call('ides:open', id);
  if (act === 'ext') { const r = fail(await sw.call('ext:install', id)); if (r && r.ok && r.message) alert(r.message); return; }
  if (act === 'change') return fail(await sw.call('ides:change', id));
  if (act === 'remove') return fail(await sw.call('ides:remove', id));
  if (act === 'normal') { const r = fail(await sw.call('ide:login', null, id)); if (r && r.ok && r.message) alert(r.message); }
});

// Settings › Claude project data and About (from the pushed state).
function renderClaudeHome() {
  const c = S.claudeHome; if (!c) return;
  $('#ch-dir').textContent = c.real;
  $('#ch-note').textContent = c.busy ? c.busy : c.moved ? `Moved here; ${c.path} links to it.` : 'The default location.';
  $('#ch-default').hidden = !c.moved || !!c.busy;
  $('#ch-move').disabled = $('#ch-open').disabled = !!c.busy;
  $('#ch-old').hidden = !c.old || !!c.busy;
  $('#ch-old-text').textContent = c.old ? `The old copy is still at ${c.old}.` : '';
}
$('#ch-open').onclick = () => sw.call('claudeHome:open');
$('#ch-move').onclick = async () => fail(await sw.call('claudeHome:move', false));
$('#ch-default').onclick = async () => fail(await sw.call('claudeHome:move', true));
$('#ch-old-delete').onclick = async () => fail(await sw.call('claudeHome:deleteOld'));

function renderAbout() {
  $('#ab-version').textContent = S.version || '';
  const u = S.update, st = $('#up-status'), btn = $('#up-install');
  btn.hidden = true;
  if (!u) st.textContent = '';
  else if (u.checking) st.textContent = 'Checking…';
  else if (u.error) st.textContent = `Couldn't check: ${u.error}`;
  else if (u.newer) {
    st.textContent = u.progress != null ? `Downloading ${Math.round(u.progress * 100)}%…` : `Version ${u.latest} is available.`;
    btn.hidden = u.progress != null;
    btn.textContent = u.asset ? 'Download and install' : 'Open release page';
  } else st.textContent = u.latest ? `Up to date (latest: ${u.latest}).` : 'No releases published yet.';
  document.querySelector('nav [data-view="settings"]').textContent = `Settings${u && u.newer ? ' ●' : ''}`;
}
$('#ab-repo').onclick = async () => { const a = await sw.call('app:about'); sw.call('openExternal', a.repo); };
for (const b of document.querySelectorAll('.author [data-href]')) b.onclick = () => sw.call('openExternal', b.dataset.href);
$('#up-check').onclick = async () => { $('#up-status').textContent = 'Checking…'; await sw.call('update:check'); };
$('#up-install').onclick = async () => fail(await sw.call('update:install'));

// Projects tab (read when shown, and after a change).
let P = null;
async function loadProjects() { P = await sw.call('projects:list'); renderProjects(); }
function renderProjects() {
  const el = $('#projects');
  if (!P) { el.innerHTML = '<p class="empty">Loading…</p>'; return; }
  if (!P.length) { el.innerHTML = '<p class="empty">No projects yet. They appear once Claude Code has worked in a folder.</p>'; return; }
  el.innerHTML = P.map((p, i) => {
    const n = p.sessions.length;
    const titles = p.sessions.slice(0, 3).filter(s => s.title).map(s => `<span>${esc(s.title)}</span>`).join('');
    const why = p.scratch ? 'Scratch sessions live in the desktop app’s own data' : p.protected ? 'This folder is a drive, your user folder or a system folder' : '';
    return `<div class="project" data-i="${i}">
      <div class="main">
        <div class="name">${p.path ? `<button class="link" data-act="open" title="Open folder">${esc(p.name)}</button>` : esc(p.name)}</div>
        ${p.path ? `<div class="path" title="${esc(p.path)}">${esc(p.path)}</div>` : ''}
        <div class="meta">${n} conversation${n === 1 ? '' : 's'} · last active ${ago(p.lastActivityAt)}</div>
        ${titles ? `<div class="titles">${titles}</div>` : ''}
      </div>
      <div class="acts">
        <button class="small" data-act="copy" ${why ? `disabled title="${esc(why)}"` : ''}>Copy</button>
        <button class="small danger" data-act="delete" ${why ? `disabled title="${esc(why)}"` : ''}>Delete</button>
      </div>
    </div>`;
  }).join('');
}
$('#projects').addEventListener('click', async e => {
  const b = e.target.closest('button[data-act]'); if (!b) return;
  const p = P[Number(b.closest('.project').dataset.i)];
  if (b.dataset.act === 'open') return sw.call('projects:open', p.path);
  b.disabled = true; const label = b.textContent; b.textContent = b.dataset.act === 'copy' ? 'Copying…' : 'Deleting…';
  const r = fail(await sw.call(b.dataset.act === 'copy' ? 'projects:copy' : 'projects:delete', p.path));
  b.disabled = false; b.textContent = label;
  if (r && r.ok && b.dataset.act === 'delete') loadProjects();
});
$('#p-add').onclick = async () => {
  const r = fail(await sw.call('projects:add'));
  if (r && r.ok) { alert(`Added ${r.path} with ${r.sessions} conversation${r.sessions === 1 ? '' : 's'}. They show in switcher desktop windows the next time one opens.`); loadProjects(); }
};

function render() {
  if (!S) return;
  renderAccounts(); renderTasks(); renderSettings(); renderClaudeHome(); renderAbout(); renderIdes(); renderExtStatus(); loadIdeIcons();
  document.querySelector('nav [data-view="tasks"]').textContent = `Tasks${S.tasks.some(t => t.status === 'running' || t.status === 'waiting-limit') ? ' ●' : ''}`;
}

function show(view) {
  for (const b of document.querySelectorAll('nav button')) b.classList.toggle('on', b.dataset.view === view);
  for (const v of document.querySelectorAll('.view')) v.classList.toggle('on', v.id === `view-${view}`);
  if (view === 'projects') loadProjects();
}

document.querySelector('nav').addEventListener('click', e => { if (e.target.dataset.view) show(e.target.dataset.view); });
$('#refresh').onclick = () => sw.call('usage:refresh');
$('#add').onclick = () => sw.call('account:add');

$('#accounts').addEventListener('click', async e => {
  const b = e.target.closest('button[data-act]'); if (!b) return;
  const id = b.closest('.card').dataset.id, a = S.accounts.find(x => x.id === id);
  const act = b.dataset.act;
  if (act === 'ide-menu') { ideMenuFor = ideMenuFor === id ? null : id; renderAccounts(); return; }
  if (act === 'ide-settings') { ideMenuFor = null; show('settings'); $('#ides-panel').scrollIntoView({ block: 'start' }); return; }
  if (act === 'ide') {
    ideMenuFor = null; renderAccounts();
    const r = await sw.call('ide:login', id, b.dataset.ide);
    if (r && !r.ok && r.reason) alert(r.reason); else if (r && r.message) alert(r.message);
    return;
  }
  if (act === 'desktop') { const r = await sw.call('desktop:open', id); if (r && !r.ok && r.reason) alert(r.reason); }
  else if (act === 'signin') sw.call('account:signIn', id);
  else if (act === 'code') { b.textContent = 'Signing in… (see browser)'; await sw.call('account:codeSignIn', id); }
  else if (act === 'wrap') { const r = await sw.call('account:wrapUp', id, !a.forced); if (r && !r.ok) alert(r.reason); }
  else if (act === 'remove') sw.call('account:remove', id);
});
$('#accounts').addEventListener('change', e => {
  const f = e.target.dataset.field; if (!f) return;
  const id = e.target.closest('.card').dataset.id;
  const num = el => (el.value ? Number(el.value) : null);
  if (f === 'wrapAtFive' || f === 'wrapAtWeek') {
    // Save both windows as shown, replacing an older single limit.
    const card = e.target.closest('.card');
    return sw.call('account:update', id, { wrapAtFive: num(card.querySelector('[data-field=wrapAtFive]')), wrapAtWeek: num(card.querySelector('[data-field=wrapAtWeek]')), wrapAt: null });
  }
  const v = f === 'disabled' ? !e.target.checked : f === 'tier' ? num(e.target) : e.target.value;
  sw.call('account:update', id, { [f]: v });
});

$('#tasks').addEventListener('click', e => {
  const b = e.target.closest('button[data-act]'); if (!b) return;
  const id = b.closest('.task').dataset.id, act = b.dataset.act;
  if (act === 'desktop') return sw.call('task:openDesktop', id).then(r => { if (r && !r.ok && r.reason) alert(r.reason); });
  if (act === 'log') { openLogs.has(id) ? openLogs.delete(id) : openLogs.add(id); renderTasks(); }
  else if (act === 'remove') { if (confirm('Delete this task from the list? The session and its files stay.')) sw.call('task:remove', id); }
  else sw.call(`task:${act}`, id);
});

$('#t-pick').onclick = async () => { const p = await sw.call('pickFolder'); if (p) $('#t-cwd').value = p; };
$('#newtask').addEventListener('submit', async e => {
  e.preventDefault();
  const id = await sw.call('task:create', {
    cwd: $('#t-cwd').value.trim(), prompt: $('#t-prompt').value.trim(), mode: $('#t-mode').value,
    model: $('#t-model').value || null, maxHours: Number($('#t-hours').value) || 10,
    sessionId: $('#t-session').value.trim() || null, branch: $('#t-branch').checked,
  });
  $('#t-prompt').value = ''; $('#t-session').value = '';
  openLogs.add(id);
});

$('#view-settings').addEventListener('change', e => {
  const k = (e.target.id || '').replace(/^s-/, ''); if (!S || !(k in S.settings)) return;
  sw.call('settings:set', { [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.type === 'number' ? Number(e.target.value) : e.target.value });
});
$('#plugin').addEventListener('click', async e => {
  if (e.target.id !== 'plugin-install') return;
  e.target.disabled = true; e.target.textContent = 'Installing…';
  const r = await sw.call('plugin:install');
  const out = $('#plugin-out'); out.hidden = false; out.textContent = r.output || (r.ok ? 'Installed.' : 'Failed.');
});

sw.on('state', s => { S = s; render(); });
sw.on('ui:newTask', () => { show('tasks'); $('#t-prompt').focus(); });
sw.on('ui:task', id => { show('tasks'); openLogs.add(id); render(); });
sw.call('state').then(s => { S = s; render(); });
setInterval(render, 30000); // keep "resets in" fresh

