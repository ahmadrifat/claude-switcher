const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-'));
process.env.USERPROFILE = path.join(tmp, 'home'); process.env.HOME = process.env.USERPROFILE;
const ext = require('../lib/extension');

function editor(name, dataFolderName) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(path.join(dir, 'resources', 'app', 'out'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'resources', 'app', 'product.json'), JSON.stringify({ nameShort: name, dataFolderName }));
  fs.writeFileSync(path.join(dir, 'resources', 'app', 'out', 'cli.js'), '');
  return { name, dir, exe: path.join(dir, `${name}.exe`) };
}

test('finds the extension folder and installed version of an editor', () => {
  const ide = editor('Antigravity IDE', '.antigravity-ide');
  const info = ext.editorInfo(ide);
  assert.strictEqual(info.extDir, path.join(process.env.USERPROFILE, '.antigravity-ide', 'extensions'));
  assert.ok(info.cli);
  assert.strictEqual(ext.installedVersion(ide), null);
  for (const v of ['0.5.0', '0.10.0']) {
    const d = path.join(info.extDir, `${ext.EXT_ID}-${v}`); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'package.json'), '{}');
  }
  assert.strictEqual(ext.installedVersion(ide), '0.10.0');
  fs.writeFileSync(path.join(info.extDir, 'extensions.json'), JSON.stringify([{ identifier: { id: ext.EXT_ID }, version: '0.5.0' }]));
  assert.strictEqual(ext.installedVersion(ide), '0.5.0'); // what the editor says is current
});

test('a portable editor keeps extensions in its data folder', () => {
  const ide = editor('Code', '.vscode');
  fs.mkdirSync(path.join(ide.dir, 'data', 'user-data'), { recursive: true });
  assert.strictEqual(ext.editorInfo(ide).extDir, path.join(ide.dir, 'data', 'extensions'));
});

test('the newest release and its .vsix are found', async () => {
  const fake = async () => ({ ok: true, status: 200, json: async () => ({ tag_name: 'v0.7.0', html_url: 'https://github.com/x', assets: [{ name: 'notes.txt' }, { name: 'claude-switcher-vscode-0.7.0.vsix', browser_download_url: 'https://example.invalid/a.vsix', size: 9 }] }) });
  const r = await ext.latest(fake);
  assert.deepStrictEqual([r.version, r.asset.name], ['0.7.0', 'claude-switcher-vscode-0.7.0.vsix']);
  assert.strictEqual(await ext.latest(async () => ({ ok: false, status: 404 })), null);
});
