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

// The newest release of a GitHub project: { tag, html_url, assets, body } or
// null when there is none. Asks GitHub's API first; when that refuses (it
// allows 60 questions an hour per internet connection without a sign-in), the
// release page itself says which version is newest, and the file name is
// known from how releases are built (assetName(version)).
async function latestRelease(repo, assetName, fetchFn = fetch) {
  const r = await fetchFn(`https://api.github.com/repos/${repo}/releases/latest`, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'claude-switcher' } });
  if (r.status === 404) return null;
  if (r.ok) return r.json();
  if (r.status !== 403 && r.status !== 429) throw new Error(`GitHub answered ${r.status}.`);
  const page = await fetchFn(`https://github.com/${repo}/releases/latest`, { headers: { 'User-Agent': 'claude-switcher' }, redirect: 'follow' });
  const m = /\/releases\/tag\/([^/?#]+)/.exec(page.url || '');
  if (!m) { if (page.ok || page.status === 404) return null; throw new Error(`GitHub answered ${page.status}.`); }
  const tag = decodeURIComponent(m[1]);
  const name = assetName(tag.replace(/^v/i, ''));
  return { tag_name: tag, html_url: `https://github.com/${repo}/releases/tag/${tag}`, body: '', assets: [{ name, browser_download_url: `https://github.com/${repo}/releases/download/${tag}/${name}`, size: 0 }] };
}

// { current, latest, newer, url, notes, asset: { name, url, size } | null }
async function check(current, fetchFn = fetch) {
  const j = await latestRelease(REPO, v => `Claude-Switcher-Setup-${v}.exe`, fetchFn);
  if (!j) return { current, latest: null, newer: false, url: RELEASES, notes: '', asset: null };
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

module.exports = { REPO, RELEASES, newer, check, download, latestRelease };
