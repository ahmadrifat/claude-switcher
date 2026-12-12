// The environment a program gets when started from the Start menu. The
// switcher may itself have been started from a shell or a Claude Code session,
// whose proxy, CA and Claude Code variables must not leak into the desktop app
// or into tasks: e.g. HTTPS_PROXY pointing at a local relay without the CA
// that relay needs gives "unable to verify the first certificate".
const { execFileSync } = require('child_process');

const SESSION_ONLY = /^(HTTPS?_PROXY|ALL_PROXY|NO_PROXY|NODE_.*|ELECTRON_.*|CLAUDE.*|ANTHROPIC_.*|OTEL_.*|MCP_.*|GRAFT.*|TRAIL.*|SHELL|TERM|TERM_PROGRAM|COLORTERM|GIT_EDITOR|VSCODE_.*|CHROME_CRASHPAD_.*)$/i;

let registryCache;
// Variables set in Windows itself (user and machine), upper-cased names.
function registryEnv() {
  if (registryCache) return registryCache;
  registryCache = new Set();
  if (process.platform !== 'win32') return registryCache;
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "foreach ($s in 'User','Machine') { [Environment]::GetEnvironmentVariables($s).Keys }"], { windowsHide: true, timeout: 15000 });
    for (const k of String(out).split(/\r?\n/)) if (k.trim()) registryCache.add(k.trim().toUpperCase());
  } catch {}
  return registryCache;
}

// process.env without variables a parent shell or session added, keeping any
// that are really set in Windows (so a proxy you configured yourself stays).
function cleanEnv(extra = {}) {
  const reg = registryEnv();
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (SESSION_ONLY.test(k) && !reg.has(k.toUpperCase())) continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

module.exports = { cleanEnv, registryEnv };
