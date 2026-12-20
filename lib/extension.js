// The Claude Switcher extension for VS Code-based editors. It is not shipped
// with the switcher: it is downloaded from the newest release of its own
// GitHub project and installed with the editor's own command-line installer.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { findProduct } = require('./ides');
const { newer, download } = require('./update');

const REPO = 'ahmadrifat/claude-switcher-extension';
const RELEASES = `https://github.com/${REPO}/releases`;
const EXT_ID = 'claude-switcher-vscode.claude-switcher-vscode';

// { version, url, asset: { name, url, size } } of the newest release, or null.
async function latest(fetchFn = fetch) {
  const r = await fetchFn(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'claude-switcher' } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`GitHub answered ${r.status}.`);
  const j = await r.json();
  const a = (j.assets || []).find(x => /\.vsix$/i.test(x.name));
  if (!a) return null;
  return { version: String(j.tag_name || '').replace(/^v/i, ''), url: j.html_url || RELEASES, asset: { name: a.name, url: a.browser_download_url, size: a.size } };
}

// Where an editor keeps its extensions: <install>\data\extensions when it is
// portable, else %USERPROFILE%\<dataFolderName>\extensions (e.g. .vscode).
function editorInfo(ide) {
  const productFile = findProduct(ide.dir);
  let p = {}; try { p = JSON.parse(fs.readFileSync(productFile, 'utf8')); } catch {}
  const portable = path.join(ide.dir, 'data');
  const extDir = fs.existsSync(path.join(portable, 'user-data'))
    ? path.join(portable, 'extensions')
    : path.join(os.homedir(), p.dataFolderName || '.vscode', 'extensions');
  const cli = productFile ? path.join(path.dirname(productFile), 'out', 'cli.js') : null;
  return { extDir, cli: cli && fs.existsSync(cli) ? cli : null };
}

// The installed version of the extension in this editor, or null.
function installedVersion(ide) {
  const { extDir } = editorInfo(ide);
  let best = null;
  let names = []; try { names = fs.readdirSync(extDir); } catch { return null; }
  for (const n of names) {
    if (!n.toLowerCase().startsWith(`${EXT_ID}-`)) continue;
    const v = n.slice(EXT_ID.length + 1);
    if (!fs.existsSync(path.join(extDir, n, 'package.json'))) continue;
    if (!best || newer(v, best)) best = v;
  }
  // VS Code keeps old folders until it restarts; extensions.json says which is current.
  try {
    const list = JSON.parse(fs.readFileSync(path.join(extDir, 'extensions.json'), 'utf8'));
    const e = list.find(x => x && x.identifier && String(x.identifier.id).toLowerCase() === EXT_ID);
    if (e && e.version) return e.version;
  } catch {}
  return best;
}

// Install a .vsix into the editor, the way `code --install-extension` does:
// the editor's own program runs its command-line script.
function installVsix(ide, vsix, env) {
  const { cli } = editorInfo(ide);
  if (!cli) return Promise.reject(new Error(`${ide.name} has no command-line installer (resources\\app\\out\\cli.js).`));
  return new Promise((resolve, reject) => execFile(ide.exe, [cli, '--install-extension', vsix, '--force'],
    { env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, timeout: 180000 },
    (e, out, err) => (e ? reject(new Error(String(err || out || e.message).trim().split(/\r?\n/).slice(-3).join(' '))) : resolve(String(out).trim()))));
}

// Download the newest release and install it. Returns the version installed.
async function install(ide, rel, env, fetchFn = fetch) {
  const file = await download(rel.asset, fetchFn);
  try { await installVsix(ide, file, env); } finally { try { fs.unlinkSync(file); } catch {} }
  return rel.version;
}

module.exports = { REPO, RELEASES, EXT_ID, latest, editorInfo, installedVersion, installVsix, install };
