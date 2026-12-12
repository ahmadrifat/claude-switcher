// Reads an account's plan usage with its own claude.ai sign-in (the endpoint
// behind Settings > Usage; not a public API). Uses the session's cookies via
// session.fetch; if that is refused (e.g. a browser check), falls back to a
// hidden window that runs the same requests from the page.
const { BrowserWindow } = require('electron');

const PROBE = `(async () => {
  const j = async (u) => { const r = await fetch(u, { credentials: 'include' }); if (!r.ok) { const e = new Error(u + ' ' + r.status); e.status = r.status; throw e; } return r.json(); };
  try {
    const orgs = await j('/api/organizations');
    if (!Array.isArray(orgs) || !orgs.length) return { error: 'no-org' };
    const org = orgs.find(o => (o.capabilities || []).includes('chat')) || orgs[0];
    let account = null; try { account = await j('/api/account'); } catch (e) {}
    const usage = await j('/api/organizations/' + org.uuid + '/usage');
    return { org, account, usage };
  } catch (e) { return { error: String(e.message), status: e.status || 0 }; }
})()`;

function planOf(org) {
  const caps = (org && org.capabilities) || [];
  if (caps.includes('claude_max')) return 'Max';
  if (caps.includes('claude_pro')) return 'Pro';
  if (caps.includes('raven') || caps.includes('claude_team')) return 'Team';
  return 'Free';
}
const pct = b => (b && typeof b.utilization === 'number' ? Math.round(b.utilization * 10) / 10 : null);
const ms = t => (t ? Date.parse(t) || null : null);

function normalize(r) {
  if (!r || r.error) return { signedIn: !(r && (r.status === 401 || r.status === 403 || r.error === 'no-org')) ? null : false, error: r && r.error };
  const u = r.usage || {};
  return {
    signedIn: true,
    email: r.account && (r.account.email_address || r.account.email) || null,
    name: r.account && (r.account.display_name || r.account.full_name) || null,
    plan: planOf(r.org),
    accountUuid: r.account && (r.account.uuid || r.account.account_uuid) || null, orgUuid: r.org && r.org.uuid || null,
    fiveHour: pct(u.five_hour), sevenDay: pct(u.seven_day),
    fiveHourResetsAt: ms(u.five_hour && u.five_hour.resets_at), sevenDayResetsAt: ms(u.seven_day && u.seven_day.resets_at),
    updatedAt: Date.now(), source: 'claude.ai',
  };
}

async function viaSession(ses) {
  const j = async u => {
    const r = await ses.fetch(`https://claude.ai${u}`, { headers: { accept: 'application/json' } });
    if (!r.ok) { const e = new Error(`${u} ${r.status}`); e.status = r.status; throw e; }
    const type = r.headers.get('content-type') || '';
    if (!type.includes('json')) { const e = new Error(`${u} not json`); e.status = 0; throw e; }
    return r.json();
  };
  try {
    const orgs = await j('/api/organizations');
    if (!Array.isArray(orgs) || !orgs.length) return { error: 'no-org' };
    const org = orgs.find(o => (o.capabilities || []).includes('chat')) || orgs[0];
    let account = null; try { account = await j('/api/account'); } catch {}
    const usage = await j(`/api/organizations/${org.uuid}/usage`);
    return { org, account, usage };
  } catch (e) { return { error: e.message, status: e.status || 0 }; }
}

async function viaWindow(partition) {
  const w = new BrowserWindow({ show: false, webPreferences: { partition, contextIsolation: true } });
  try {
    await w.loadURL('https://claude.ai/new');
    return await w.webContents.executeJavaScript(PROBE, true);
  } catch (e) { return { error: e.message }; } finally { if (!w.isDestroyed()) w.destroy(); }
}

async function fetchUsage(ses, partition) {
  let r = await viaSession(ses);
  if (r.error && r.status !== 401 && r.status !== 403 && r.error !== 'no-org') r = await viaWindow(partition);
  return normalize(r);
}

// From Claude Code's rate_limit_event (live, during a task).
function fromRateLimit(info) {
  const w = info.unifiedWindows || {};
  const p = b => (b && typeof b.utilization === 'number' ? Math.round(b.utilization * 1000) / 10 : null);
  const t = b => (b && b.resetsAt ? b.resetsAt * 1000 : null);
  const out = { updatedAt: Date.now(), source: 'claude-code' };
  if (w.five_hour) { out.fiveHour = p(w.five_hour); out.fiveHourResetsAt = t(w.five_hour); }
  if (w.seven_day) { out.sevenDay = p(w.seven_day); out.sevenDayResetsAt = t(w.seven_day); }
  if (info.status && !/^allowed/.test(info.status)) { out.limited = true; out.limitedUntil = info.resetsAt ? info.resetsAt * 1000 : null; }
  return out;
}

module.exports = { fetchUsage, fromRateLimit, normalize };
