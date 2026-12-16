// VS Code-based editors (VS Code, Windsurf, Cursor, Antigravity, Trae, Qoder…)
// and which Claude account their Claude Code extension uses.
//
// The Claude extension starts Claude Code with the variables listed in the
// editor setting `claudeCode.environmentVariables` ([{ name, value }]).
// Pointing CLAUDE_CONFIG_DIR there at an account's Claude Code folder makes
// the extension use that account's sign-in. Only that one entry is changed;
// the rest of the settings file, comments included, stays as it is.
const fs = require('fs');
const os = require('os');
const path = require('path');
const jsonc = require('jsonc-parser');

const SETTING = 'claudeCode.environmentVariables';
const VAR = 'CLAUDE_CONFIG_DIR';

function readProduct(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }

// The product.json of an install folder: <dir>\resources\app\product.json, or
// in a newer VS Code layout <dir>\<version>\resources\app\product.json.
function findProduct(dir) {
  const direct = path.join(dir, 'resources', 'app', 'product.json');
  if (fs.existsSync(direct)) return direct;
  let best = null, bestTime = 0;
  let entries = []; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch {}
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const f = path.join(dir, e.name, 'resources', 'app', 'product.json');
    try { const t = fs.statSync(f).mtimeMs; if (t > bestTime) { best = f; bestTime = t; } } catch {}
  }
  return best;
}

// From a chosen .exe or install folder: { name, exe, dir, settings, portable }.
// Throws when it isn't a VS Code-based editor.
function inspect(chosen, appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')) {
  let st; try { st = fs.statSync(chosen); } catch { throw new Error(`${chosen} doesn't exist.`); }
  chosen = path.resolve(chosen);
  let dir = st.isDirectory() ? chosen : path.dirname(chosen);
  let productFile = findProduct(dir);
  if (!productFile && st.isDirectory()) { // chose a parent folder? look one level down
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory() && (productFile = findProduct(path.join(dir, e.name)))) { dir = path.join(dir, e.name); break; }
    }
  }
  const p = productFile && readProduct(productFile);
  if (!p || !p.nameShort) throw new Error("That isn't a VS Code-based editor (no product.json found next to it).");
  let exe = st.isDirectory() ? null : chosen;
  if (!exe) {
    const exes = fs.readdirSync(dir).filter(f => /\.exe$/i.test(f) && !/^unins|uninstall|crashpad|update/i.test(f));
    exe = exes.find(f => f.toLowerCase() === `${p.nameShort}.exe`.toLowerCase())
      || exes.find(f => p.win32ExeBasename && f.toLowerCase() === `${p.win32ExeBasename}.exe`.toLowerCase())
      || exes[0];
    if (!exe) throw new Error(`No program (.exe) found in ${dir}.`);
    exe = path.join(dir, exe);
  }
  const portable = path.join(dir, 'data', 'user-data');
  const userDir = fs.existsSync(portable) ? portable : path.join(appData, p.nameShort);
  return { name: p.nameLong || p.nameShort, exe, dir, settings: path.join(userDir, 'User', 'settings.json'), portable: userDir === portable };
}

function readText(file) { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } }

// The CLAUDE_CONFIG_DIR the editor's Claude extension gets, or null.
function currentConfigDir(settingsFile) {
  const v = jsonc.parse(readText(settingsFile) || '{}', [], { allowTrailingComma: true });
  const list = v && Array.isArray(v[SETTING]) ? v[SETTING] : [];
  const e = list.find(x => x && x.name === VAR);
  return e && typeof e.value === 'string' ? e.value : null;
}

// Point the editor's Claude extension at configDir, or back to the normal
// sign-in when configDir is null. Other variables in the setting are kept.
function setConfigDir(settingsFile, configDir) {
  const text = readText(settingsFile);
  const v = jsonc.parse(text || '{}', [], { allowTrailingComma: true }) || {};
  const list = (Array.isArray(v[SETTING]) ? v[SETTING] : []).filter(x => !(x && x.name === VAR));
  if (configDir) list.push({ name: VAR, value: path.resolve(configDir) });
  const value = list.length ? list : undefined;
  const base = text.trim() ? text : '{}\n';
  const edits = jsonc.modify(base, [SETTING], value, { formattingOptions: { insertSpaces: true, tabSize: 4, eol: base.includes('\r\n') ? '\r\n' : '\n' } });
  const out = jsonc.applyEdits(base, edits);
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  const backup = `${settingsFile}.claude-switcher.bak`;
  if (text && !fs.existsSync(backup)) fs.writeFileSync(backup, text); // the original, once
  const tmp = `${settingsFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, out);
  fs.renameSync(tmp, settingsFile);
}

// ------------------------------------------------------------ the running editor
const { execFile } = require('child_process');
const ps = (script, timeout = 30000) => new Promise(res => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout }, (e, out) => res(e ? '' : String(out))));
const psq = s => `'${String(s).replace(/'/g, "''")}'`;

// Process ids of this editor (any process started from its exe).
async function pids(exe) {
  if (process.platform !== 'win32') return [];
  const out = await ps(`Get-CimInstance Win32_Process -Filter "Name=${psq(path.basename(exe))}" | Where-Object { $_.ExecutablePath -eq ${psq(exe)} } | ForEach-Object { $_.ProcessId }`);
  return out.split(/\r?\n/).map(s => parseInt(s, 10)).filter(Boolean);
}
const isRunning = async exe => (await pids(exe)).length > 0;

// Ask every window of the editor to close, like clicking its X: the editor
// still asks about unsaved files. Resolves true once it has exited.
async function closeGracefully(exe, timeoutMs = 120000) {
  const script = `
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class W {
  public delegate bool P(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(P f, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
}
"@
$ids = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq ${psq(exe)} } | ForEach-Object { [uint32]$_.ProcessId })
[W]::EnumWindows({ param($h, $l) $p = 0; [void][W]::GetWindowThreadProcessId($h, [ref]$p); if ($ids -contains $p -and [W]::IsWindowVisible($h)) { [void][W]::PostMessage($h, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) }; $true }, [IntPtr]::Zero) | Out-Null`;
  await ps(script);
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    await new Promise(r => setTimeout(r, 1500));
    if (!(await isRunning(exe))) return true;
  }
  return false;
}

// Start the editor normally; it reopens the folders it had open.
// Started through Explorer, as from the Start menu, so it gets the normal
// Windows environment and none of the switcher's.
function start(exe) {
  const { spawn } = require('child_process');
  if (process.platform === 'win32') spawn('explorer.exe', [exe], { detached: true, stdio: 'ignore' }).unref();
  else spawn(exe, [], { detached: true, stdio: 'ignore' }).unref();
}

module.exports = { SETTING, VAR, inspect, findProduct, currentConfigDir, setConfigDir, pids, isRunning, closeGracefully, start };
