// Persistent app state: the list of accounts, which one is active, and the
// usage snapshot shared with the Claude Code hook (usage-state.json).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const COLORS = ['#c96442', '#4a7bd0', '#3f9a6b', '#a35bc4', '#c9a142', '#d0567a'];

class Store {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'accounts.json');
    this.usageFile = path.join(dir, 'usage-state.json');
    this.handoffDir = path.join(dir, 'handoffs');
    fs.mkdirSync(this.handoffDir, { recursive: true });
    this.data = readJson(this.file, { accounts: [], activeId: null, tab: 'chat' });
    this.usage = readJson(this.usageFile, { usage: {}, forceWrapUp: {}, threshold: 99 });
    if (!this.data.accounts.length) this.addAccount();
    if (!this.get(this.data.activeId)) this.data.activeId = this.data.accounts[0].id;
    this.save();
    this.saveUsage();
  }

  get accounts() { return this.data.accounts; }
  get activeId() { return this.data.activeId; }
  get(id) { return this.data.accounts.find(a => a.id === id); }
  active() { return this.get(this.data.activeId); }

  addAccount() {
    const n = this.data.accounts.length + 1;
    const acct = {
      id: crypto.randomBytes(4).toString('hex'),
      label: `Account ${n}`,
      email: null,
      color: COLORS[(n - 1) % COLORS.length],
      createdAt: Date.now(),
      signedIn: false,
    };
    this.data.accounts.push(acct);
    this.save();
    return acct;
  }

  update(id, patch) {
    const a = this.get(id);
    if (!a) return;
    Object.assign(a, patch);
    this.save();
  }

  remove(id) {
    this.data.accounts = this.data.accounts.filter(a => a.id !== id);
    delete this.usage.usage[id];
    delete this.usage.forceWrapUp[id];
    if (!this.data.accounts.length) this.addAccount();
    if (this.data.activeId === id) this.data.activeId = this.data.accounts[0].id;
    this.save();
    this.saveUsage();
  }

  setActive(id) { if (this.get(id)) { this.data.activeId = id; this.save(); } }
  setTab(tab) { this.data.tab = tab; this.save(); }

  setUsage(id, u) { this.usage.usage[id] = u; this.saveUsage(); }
  setForceWrapUp(id, on) {
    if (on) this.usage.forceWrapUp[id] = Date.now(); else delete this.usage.forceWrapUp[id];
    this.saveUsage();
  }

  save() { writeJson(this.file, this.data); }
  saveUsage() { writeJson(this.usageFile, this.usage); }
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJson(file, value) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

module.exports = { Store, readJson, writeJson };
