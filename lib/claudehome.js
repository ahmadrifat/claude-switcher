// Where Claude keeps its project data: ~/.claude (conversations, history,
// plugins, settings) for Claude Code and the desktop app's Code tab. Moving it
// leaves a junction at ~/.claude pointing to the new place, so every program
// keeps using the same path. Moving it back removes the junction.
// The previous location is kept when the data was copied (another drive), so
// nothing is lost if something goes wrong; Settings offers to delete it.
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = () => path.join(os.homedir(), '.claude');
const isLink = p => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };
const sameVolume = (a, b) => path.parse(path.resolve(a)).root.toLowerCase() === path.parse(path.resolve(b)).root.toLowerCase();
const isEmptyDir = d => { try { return fs.readdirSync(d).length === 0; } catch { return false; } };

// { path: ~/.claude, real: where the data is, moved: bool }
function info() {
  const h = home();
  let real = h;
  try { real = fs.realpathSync(h); } catch {}
  return { path: h, real, moved: isLink(h) };
}

// Copy a tree. Links inside it are recreated: one pointing inside the tree
// points inside the copy, any other keeps its target.
async function copyTree(from, to, root = from, newRoot = to, progress = () => {}) {
  await fs.promises.mkdir(to, { recursive: true });
  for (const e of await fs.promises.readdir(from, { withFileTypes: true })) {
    const s = path.join(from, e.name), d = path.join(to, e.name);
    if (isLink(s)) {
      let target; try { target = fs.readlinkSync(s); } catch { continue; }
      const rel = path.relative(root, path.resolve(path.dirname(s), target));
      const t = !rel.startsWith('..') && !path.isAbsolute(rel) ? path.join(newRoot, rel) : target;
      try { fs.symlinkSync(t, d, 'junction'); } catch {}
      continue;
    }
    if (e.isDirectory()) await copyTree(s, d, root, newRoot, progress);
    else if (e.isFile()) { await fs.promises.copyFile(s, d); progress(); }
  }
}

// Delete a tree without following links (links are removed as links).
function removeTree(dir) {
  if (isLink(dir)) { try { fs.unlinkSync(dir); } catch { fs.rmdirSync(dir); } return; }
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (isLink(p)) { try { fs.unlinkSync(p); } catch { fs.rmdirSync(p); } continue; }
    if (e.isDirectory()) removeTree(p); else fs.unlinkSync(p);
  }
  fs.rmdirSync(dir);
}

const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

// Check a destination before moving. Returns an error message or null.
function checkTarget(to) {
  const { real } = info();
  const t = path.resolve(to);
  const rel = path.relative(real, t);
  if (!rel) return 'The data is already there.';
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) return 'The new folder cannot be inside the current one.';
  const back = path.relative(t, real);
  if (back && !back.startsWith('..') && !path.isAbsolute(back) && path.resolve(to) !== home()) return 'The new folder cannot contain the current one.';
  if (fs.existsSync(t) && !isEmptyDir(t)) return `${t} is not empty.`;
  return null;
}

// Move the data to `to`, or back to ~/.claude when `to` is null.
// Returns { to, old }: old is a leftover copy (another drive) or null.
async function move(to, progress) {
  const h = home();
  const cur = info();
  const dest = to ? path.resolve(to) : h;
  if (to) { const err = checkTarget(to); if (err) throw new Error(err); }
  else if (!cur.moved) throw new Error('The data is already in the default place.');
  if (!fs.existsSync(cur.real)) throw new Error(`${cur.real} does not exist.`);

  let old = null;
  // 1. Put the data at its destination.
  if (dest !== h) {
    if (fs.existsSync(dest)) fs.rmdirSync(dest); // empty, checked above
    fs.mkdirSync(path.dirname(dest), { recursive: true });
  }
  if (cur.moved) fs.unlinkSync(h); // the junction; the data stays where it is
  try {
    let renamed = false;
    if (sameVolume(cur.real, dest)) { try { fs.renameSync(cur.real, dest); renamed = true; } catch (e) { if (e.code !== 'EXDEV') throw e; } }
    if (!renamed) {
      try { await copyTree(cur.real, dest, cur.real, dest, progress); }
      catch (e) { try { removeTree(dest); } catch {} throw e; }
      // The original stays as the old copy: renamed when it was ~/.claude.
      old = cur.real === h ? `${h}.old-${stamp()}` : cur.real;
      if (cur.real === h) fs.renameSync(h, old);
    }
  } catch (e) {
    if (cur.moved && !fs.existsSync(h)) fs.symlinkSync(cur.real, h, 'junction'); // put things back
    throw e;
  }
  // 2. ~/.claude points to it.
  if (dest !== h) fs.symlinkSync(dest, h, 'junction');
  return { to: dest, old };
}

// Programs that keep files in ~/.claude open: the Claude desktop app and Claude
// Code (native claude.exe, or the npm version under node). Returns names.
function claudeProcesses() {
  if (process.platform !== 'win32') return Promise.resolve([]);
  const { execFile } = require('child_process');
  const script = "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'claude.exe' -or ($_.Name -eq 'node.exe' -and $_.CommandLine -like '*claude-code*') } | ForEach-Object { if ($_.ExecutablePath -like '*WindowsApps*' -or $_.ExecutablePath -like '*AnthropicClaude*') { 'Claude desktop app' } else { 'Claude Code' } } | Sort-Object -Unique";
  return new Promise(res => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 30000 },
    (e, out) => res(e ? [] : String(out).split(/\r?\n/).map(s => s.trim()).filter(Boolean))));
}

// Fixed NTFS drive? Junctions need one. Returns an error message or null.
function checkDrive(dir) {
  if (process.platform !== 'win32') return Promise.resolve(null);
  const letter = path.parse(path.resolve(dir)).root.slice(0, 1);
  if (!/^[a-z]$/i.test(letter)) return Promise.resolve('Choose a folder on a local drive (with a drive letter).');
  const { execFile } = require('child_process');
  return new Promise(res => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$v = Get-Volume -DriveLetter ${letter}; "$($v.FileSystemType)|$($v.DriveType)"`], { windowsHide: true, timeout: 30000 }, (e, out) => {
    const [fsType, type] = String(out || '').trim().split('|');
    if (e || !fsType) return res(null); // can't tell: let the move try
    if (fsType.toUpperCase() !== 'NTFS') return res(`Drive ${letter}: is ${fsType}. Choose an NTFS drive: the link that keeps ~/.claude working needs one.`);
    if (type && type !== 'Fixed') return res(`Drive ${letter}: is a ${type.toLowerCase()} drive. Choose an internal drive: Claude stops working whenever a removable one is unplugged.`);
    res(null);
  }));
}

module.exports = { home, info, move, checkTarget, checkDrive, claudeProcesses, removeTree, copyTree };
