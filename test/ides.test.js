const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ides = require('../lib/ides');
const picker = require('../lib/picker');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ides-'));

function fakeEditor(dir, product, { versioned = false, exe = `${product.nameShort}.exe` } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, exe), '');
  fs.writeFileSync(path.join(dir, 'unins000.exe'), '');
  const res = versioned ? path.join(dir, 'a1b2c3', 'resources', 'app') : path.join(dir, 'resources', 'app');
  fs.mkdirSync(res, { recursive: true });
  fs.writeFileSync(path.join(res, 'product.json'), JSON.stringify(product));
}

test('an editor is recognised from its exe or folder, in both layouts', () => {
  const appData = path.join(tmp, 'Roaming');
  const ag = path.join(tmp, 'Programs', 'Antigravity IDE');
  fakeEditor(ag, { nameShort: 'Antigravity IDE', nameLong: 'Antigravity IDE' });
  const a = ides.inspect(path.join(ag, 'Antigravity IDE.exe'), appData);
  assert.strictEqual(a.name, 'Antigravity IDE');
  assert.strictEqual(a.settings, path.join(appData, 'Antigravity IDE', 'User', 'settings.json'));
  assert.strictEqual(ides.inspect(ag, appData).exe, path.join(ag, 'Antigravity IDE.exe'));

  const code = path.join(tmp, 'Programs', 'Microsoft VS Code');
  fakeEditor(code, { nameShort: 'Code', nameLong: 'Visual Studio Code' }, { versioned: true });
  const c = ides.inspect(path.join(code, 'Code.exe'), appData);
  assert.strictEqual(c.name, 'Visual Studio Code');
  assert.strictEqual(c.settings, path.join(appData, 'Code', 'User', 'settings.json'));

  const portable = path.join(tmp, 'Programs', 'PortableCode');
  fakeEditor(portable, { nameShort: 'Code', nameLong: 'Visual Studio Code' });
  fs.mkdirSync(path.join(portable, 'data', 'user-data'), { recursive: true });
  assert.ok(ides.inspect(portable, appData).portable);

  const other = path.join(tmp, 'Programs', 'Other'); fs.mkdirSync(other, { recursive: true }); fs.writeFileSync(path.join(other, 'other.exe'), '');
  assert.throws(() => ides.inspect(path.join(other, 'other.exe'), appData), /VS Code-based/);
});

test('switching edits only our variable and keeps comments and other settings', () => {
  const f = path.join(tmp, 'User', 'settings.json');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const original = '{\n    // my font\n    "editor.fontSize": 14,\n    "claudeCode.environmentVariables": [\n        { "name": "HTTPS_PROXY", "value": "http://p:8080" }\n    ],\n}\n';
  fs.writeFileSync(f, original);
  const cfg = path.join(tmp, 'acct', 'claude-config');
  ides.setConfigDir(f, cfg);
  let text = fs.readFileSync(f, 'utf8');
  assert.match(text, /\/\/ my font/);
  assert.match(text, /"editor.fontSize": 14/);
  assert.match(text, /HTTPS_PROXY/);
  assert.strictEqual(ides.currentConfigDir(f), path.resolve(cfg));
  assert.strictEqual(fs.readFileSync(`${f}.claude-switcher.bak`, 'utf8'), original);

  ides.setConfigDir(f, path.join(tmp, 'other', 'claude-config')); // switch again: one entry only
  text = fs.readFileSync(f, 'utf8');
  assert.strictEqual((text.match(/CLAUDE_CONFIG_DIR/g) || []).length, 1);

  ides.setConfigDir(f, null); // back to normal sign-in
  assert.strictEqual(ides.currentConfigDir(f), null);
  assert.match(fs.readFileSync(f, 'utf8'), /HTTPS_PROXY/);
});

test('a missing settings file is created, and removed entries leave no empty setting', () => {
  const f = path.join(tmp, 'New', 'User', 'settings.json');
  ides.setConfigDir(f, path.join(tmp, 'acct'));
  assert.ok(ides.currentConfigDir(f));
  ides.setConfigDir(f, null);
  assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /claudeCode/);
});

test('an account can have its own hand-off limit', () => {
  const u = { fiveHour: 72, sevenDay: 10 };
  assert.strictEqual(picker.needsWrapUp(u, Date.now(), {}).wrap, false);
  assert.strictEqual(picker.needsWrapUp(u, Date.now(), {}, { wrapAt: 70 }).wrap, true);
  assert.strictEqual(picker.needsWrapUp(u, Date.now(), {}, { wrapAt: null }).wrap, false);
  const now = Date.now();
  const usage = { a: { fiveHour: 68, sevenDay: 10, updatedAt: now }, b: { fiveHour: 20, sevenDay: 10, updatedAt: now } };
  const r = picker.rank([{ id: 'a', wrapAt: 70 }, { id: 'b' }], usage, { now });
  assert.strictEqual(r.find(x => x.account.id === 'a').eligible, false); // within 5 points of its limit
  assert.strictEqual(r.find(x => x.account.id === 'b').eligible, true);
});

test('5-hour and weekly hand-off limits are separate', () => {
  const now = Date.now();
  // Defaults per window.
  assert.strictEqual(picker.needsWrapUp({ fiveHour: 82, sevenDay: 10 }, now, { wrapAtFive: 80, wrapAtWeek: 95 }).wrap, true);
  assert.strictEqual(picker.needsWrapUp({ fiveHour: 10, sevenDay: 82 }, now, { wrapAtFive: 80, wrapAtWeek: 95 }).wrap, false);
  assert.match(picker.needsWrapUp({ fiveHour: 10, sevenDay: 96 }, now, { wrapAtFive: 80, wrapAtWeek: 95 }).reason, /weekly/);
  // An account's own limits override per window.
  const acct = { wrapAtFive: 98, wrapAtWeek: 60 };
  assert.strictEqual(picker.needsWrapUp({ fiveHour: 90, sevenDay: 10 }, now, {}, acct).wrap, false);
  assert.strictEqual(picker.needsWrapUp({ fiveHour: 10, sevenDay: 61 }, now, {}, acct).wrap, true);
  // An older single wrapAt still counts for both windows.
  assert.strictEqual(picker.needsWrapUp({ fiveHour: 10, sevenDay: 72 }, now, { wrapAt: 70 }).wrap, true);
  // Not picked within 5 points of its own weekly limit.
  const usage = { a: { fiveHour: 10, sevenDay: 56, updatedAt: now } };
  assert.strictEqual(picker.rank([{ id: 'a', wrapAtWeek: 60 }], usage, { now })[0].eligible, false);
  assert.strictEqual(picker.rank([{ id: 'a', wrapAtFive: 60 }], usage, { now })[0].eligible, true);
});
