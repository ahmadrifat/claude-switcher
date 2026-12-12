// PostToolUse + UserPromptSubmit + Stop. When Claude Switcher has marked this
// session's account for wrap-up, tells the session once to write HANDOFF.md
// and records a handoff the switcher acts on:
//  - near the usage limit (automatic): at the next tool use or message;
//  - "Wrap up now" (manual): when the current reply finishes (Stop), and
//    messages typed into the window are held back until it is done. Also leaves a heartbeat so the
// switcher knows which account is in use where. The wrap-up applies only in
// sessions the switcher started (see below).
const fs = require('fs');
const path = require('path');
const { loadState, currentAccount, readJson, writeJson, readInput } = require('./common');

readInput(ev => {
  const loaded = loadState();
  if (!loaded) return;
  const { dir, state } = loaded;
  const acct = currentAccount(state);
  if (!acct) return;
  const sessionId = ev.session_id || 'unknown';
  const cwd = ev.cwd || process.cwd();

  // heartbeat (at most once a minute per account)
  const hb = path.join(dir, 'activity', `${acct.id}.json`);
  const prev = readJson(hb, null);
  if (!prev || Date.now() - prev.at > 60000 || prev.sessionId !== sessionId) {
    try { writeJson(hb, { at: Date.now(), sessionId, cwd, via: acct.via, switcher: !!(process.env.CLAUDE_SWITCHER_WINDOW || process.env.CLAUDE_SWITCHER_TASK) }); } catch {}
  }

  // Limit switching happens only where the switcher is in charge: a desktop
  // window or terminal it opened, or one of its tasks. The desktop app opened
  // from the Start menu (and a plain terminal) behave like the official app.
  if (!process.env.CLAUDE_SWITCHER_WINDOW && !process.env.CLAUDE_SWITCHER_TASK) return;
  const a = state.accounts[acct.id] || {};
  if (!a.wrap) return;
  const event = ev.hook_event_name || 'PostToolUse';
  const marker = path.join(dir, 'handoffs', `${sessionId}.json`);
  const old = readJson(marker, null);
  const asked = !!(old && old.epoch === a.wrapEpoch); // already told for this wrap-up
  const record = () => writeJson(marker, {
    sessionId, cwd, accountId: acct.id, via: acct.via, at: Date.now(), epoch: a.wrapEpoch,
    status: 'pending', reason: a.wrapReason || 'usage limit', manual: !!a.manual,
  });
  const out = o => process.stdout.write(JSON.stringify(o));

  if (a.manual) {
    // Wrap-up you asked for: let the current reply finish, then (when the
    // session is about to stop) hold it for one more step: the handoff.
    // Meanwhile messages typed into a switcher window are not sent.
    if (event === 'Stop') {
      if (asked || ev.stop_hook_active) return; // the handoff turn itself may stop
      record();
      out({ decision: 'block', reason: instructions(a, 'Your reply is finished; before stopping, hand this session off.') });
    } else if (event === 'UserPromptSubmit' && process.env.CLAUDE_SWITCHER_WINDOW) {
      out({ decision: 'block', reason: asked
        ? 'Wrap-up in progress: this session is writing its handoff, and another account continues it in the background (Claude Switcher, Tasks tab). Your message was not sent.'
        : 'A wrap-up was requested for this account in Claude Switcher. Messages are not sent until it is done; press "Cancel wrap-up" in the switcher to keep working here.' });
    }
    return;
  }

  // Near the limit (automatic): cut in at the next tool use or message, once.
  if (event === 'Stop' || asked) return;
  record();
  out({ hookSpecificOutput: { hookEventName: event, additionalContext: instructions(a, 'Finish only the step you are in the middle of; do not start new work.') } });
});

function instructions(a, first) {
  return [
    'ACCOUNT HANDOFF REQUIRED (Claude Switcher).',
    `This Claude account must stop: ${a.wrapReason || 'it is near its usage limit'}.`,
    'Another account will continue this exact session (same transcript) right after you stop. Do this now:',
    `1. ${first}`,
    '2. Write HANDOFF.md in the project root (not under .claude/, which needs approval) with these sections: Goal, Done so far, In progress (exact state, including anything half-edited),',
    '   Next steps (ordered and specific), Files touched, Commands to re-run or verify, Open questions.',
    '3. Then stop and reply with one line: "Handoff written to HANDOFF.md".',
  ].join('\n');
}
