// SessionStart. If this folder has a recent HANDOFF.md that another
// account wrote and nobody has picked up yet, tells the new session to read it
// first. Switcher tasks already prompt for it, so they are skipped.
const fs = require('fs');
const path = require('path');
const { loadState, currentAccount, readJson, writeJson, readInput } = require('./common');

readInput(ev => {
  const loaded = loadState();
  if (!loaded) return;
  const { dir, state } = loaded;
  if (process.env.CLAUDE_SWITCHER_TASK) return;
  const cwd = ev.cwd || process.cwd();
  const file = path.join(cwd, 'HANDOFF.md');
  let st; try { st = fs.statSync(file); } catch { return; }
  if (Date.now() - st.mtimeMs > 72 * 3600000) return;

  const me = currentAccount(state);
  const hdir = path.join(dir, 'handoffs');
  let pick = null;
  for (const f of (fs.existsSync(hdir) ? fs.readdirSync(hdir) : []).filter(f => f.endsWith('.json'))) {
    const h = readJson(path.join(hdir, f), null);
    if (!h || h.consumedAt || path.resolve(h.cwd || '') !== path.resolve(cwd)) continue;
    if (me && h.accountId === me.id) continue;
    if (st.mtimeMs < h.at - 1000) continue; // handoff not written yet
    if (!pick || h.at > pick.h.at) pick = { f, h };
  }
  if (!pick) return;
  writeJson(path.join(hdir, pick.f), { ...pick.h, consumedAt: Date.now(), consumedBy: me ? me.id : null, consumedSession: ev.session_id || null });
  const from = (state.accounts[pick.h.accountId] || {}).email || 'another account';
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: `A handoff from ${from} is waiting in HANDOFF.md (written ${new Date(st.mtimeMs).toLocaleString()}). ` +
        'Read it before anything else, then carry on from its "Next steps" unless the user asks for something different.',
    },
  }));
});
