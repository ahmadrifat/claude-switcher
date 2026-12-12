// Check for update: asks GitHub for the newest release of this app and, for the
// installed app, downloads its installer and runs it.
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO = 'ahmadrifat/claude-switcher';
const RELEASES = `https://github.com/${REPO}/releases`;

// 1.2.3 > 1.2.0 ? (a leading "v" and anything after "-" are ignored)
function newer(a, b) {
  const p = v => String(v || '').replace(/^v/i, '').split('-')[0].split('.').map(n => parseInt(n, 10) || 0);
  const x = p(a), y = p(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); }
  return false;
}

// { current, latest, newer, url, notes, asset: { name, url, size } | null }
async function check(current, fetchFn = fetch) {
  const r = await fetchFn(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'claude-switcher' } });
  if (r.status === 404) return { current, latest: null, newer: false, url: RELEASES, notes: '', asset: null };
  if (!r.ok) throw new Error(`GitHub answered ${r.status}.`);
  const j = await r.json();
  const a = (j.assets || []).find(x => /^Claude-Switcher-Setup-.*\.exe$/i.test(x.name));
  return {
    current, latest: String(j.tag_name || '').replace(/^v/i, ''), newer: newer(j.tag_name, current),
    url: j.html_url || RELEASES, notes: j.body || '', asset: a ? { name: a.name, url: a.browser_download_url, size: a.size } : null,
  };
}

// Download the installer into the temp folder. Returns its path.
async function download(asset, fetchFn = fetch, onProgress = () => {}) {
  const r = await fetchFn(asset.url, { headers: { 'User-Agent': 'claude-switcher' } });
  if (!r.ok) throw new Error(`Download failed (${r.status}).`);
  const file = path.join(os.tmpdir(), asset.name);
  const out = fs.createWriteStream(file);
  let got = 0;
  const reader = r.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out.write(Buffer.from(value)); got += value.length;
    onProgress(asset.size ? got / asset.size : 0);
  }
  await new Promise((res, rej) => out.end(e => (e ? rej(e) : res())));
  if (asset.size && fs.statSync(file).size !== asset.size) throw new Error('The download is incomplete.');
  return file;
}

module.exports = { REPO, RELEASES, newer, check, download };
