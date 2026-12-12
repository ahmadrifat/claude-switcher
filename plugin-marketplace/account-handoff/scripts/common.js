// Shared by the hook scripts. Finds Claude Switcher's state file and works out
// which switcher account the running Claude Code session belongs to.
const fs = require('fs');
const os = require('os');
const path = require('path');

function appDataDir() {
  if (process.env.CLAUDE_SWITCHER_DIR) return process.env.CLAUDE_SWITCHER_DIR;
  // Claude Switcher's data folder, same rule as the switcher's lib/datadir.js:
  // CLAUDE_SWITCHER_HOME, else ~/.claude-switcher.json's dataDir, else ~/.claude-switcher.
  if (process.env.CLAUDE_SWITCHER_HOME) return process.env.CLAUDE_SWITCHER_HOME;
  const ptr = readJson(path.join(os.homedir(), '.claude-switcher.json'), {});
  if (ptr && typeof ptr.dataDir === 'string' && ptr.dataDir.trim()) return ptr.dataDir;
  const home = path.join(os.homedir(), '.claude-switcher');
  if (fs.existsSync(home)) return home;
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Claude Multi-Account');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'Claude Multi-Account');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'Claude Multi-Account');
}

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
function writeJson(f, v) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(v, null, 2));
  fs.renameSync(tmp, f);
}

function loadState() {
  const dir = appDataDir();
  const state = readJson(path.join(dir, 'switch-state.json'), null);
  return state ? { dir, state } : null;
}

// Which account runs this session: the switcher's own config dir says so
// directly; otherwise match the signed-in email (the desktop app passes it in
// CLAUDE_CODE_USER_EMAIL; the CLI keeps it in .claude.json).
function currentAccount(state) {
  const cfg = process.env.CLAUDE_CONFIG_DIR;
  if (cfg) {
    const meta = readJson(path.join(cfg, 'multi-account.json'), null);
    if (meta && meta.accountId && state.accounts[meta.accountId]) return { id: meta.accountId, via: 'switcher' };
  }
  let email = process.env.CLAUDE_CODE_USER_EMAIL || null;
  if (!email) {
    const conf = readJson(path.join(cfg || os.homedir(), '.claude.json'), {});
    email = conf.oauthAccount && conf.oauthAccount.emailAddress || null;
  }
  const id = email && (state.emails || {})[email.toLowerCase()];
  return id ? { id, via: process.env.CLAUDE_CODE_ENTRYPOINT || 'cli', email } : null;
}

function readInput(cb) {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', d => { raw += d; });
  process.stdin.on('end', () => {
    try { cb(JSON.parse(raw || '{}')); } catch { /* never block Claude Code */ }
    process.exit(0);
  });
}

module.exports = { appDataDir, readJson, writeJson, loadState, currentAccount, readInput };
