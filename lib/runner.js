// Unattended tasks. Runs a Claude Code session headless on the best account,
// and when that account nears its limit lets the account-handoff hook make the
// session write HANDOFF.md, then resumes the same session on the next
// best account. Waits for a reset when every account is out.
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { execFile } = require('child_process');
const { readJson, writeJson } = require('./store');
const picker = require('./picker');

const DONE = 'TASK_COMPLETE';
const SUFFIX = `\n\n(You are working unattended; the user is away. Don't ask questions: make reasonable choices and note them. ` +
  `When the whole task is complete and checked, end your final message with a line containing only ${DONE}.)`;
const CONTINUE = `Continue the task from where you left off. Don't ask questions; make reasonable choices and note them. ` +
  `When everything is complete and checked, end your final message with a line containing only ${DONE}.`;
const HANDOFF_CONTINUE = `You are continuing this session on a different Claude account because the previous one reached its usage limit. ` +
  `Read HANDOFF.md, then carry on from its "Next steps". When everything is complete and checked, end your final message with a line containing only ${DONE}.`;
const LIMIT_CONTINUE = `You are continuing this session on a different Claude account: the previous one hit its usage limit before it could write a handoff. ` +
  `First check where things stand (the transcript above, git status, HANDOFF.md if it exists), update HANDOFF.md, then carry on. ` +
  `When everything is complete and checked, end your final message with a line containing only ${DONE}.`;

const TERMINAL = new Set(['done', 'failed', 'stopped', 'needs-input']);
const isLimitText = t => /usage limit|rate limit|limit reached|limit will reset|out of (extra )?usage|5-hour limit|weekly limit/i.test(t || '');

class Runner extends EventEmitter {
  // ctx: { userData, claude, accounts(), usage(id), setLive(id, info), refreshUsage(), authOk(acct),
  //        prepare(acct), wrapState(id), opts(), handoffDir, notify(title, body) }
  constructor(ctx) {
    super();
    this.ctx = ctx;
    this.file = path.join(ctx.userData, 'tasks.json');
    this.reportDir = path.join(ctx.userData, 'reports');
    fs.mkdirSync(this.reportDir, { recursive: true });
    this.tasks = readJson(this.file, []);
    this.live = new Map(); // taskId -> { runId, stop, timer }
    // Tasks that were running when the app closed resume on the next start.
    for (const t of this.tasks) if (!TERMINAL.has(t.status) && t.status !== 'queued') { t.status = 'queued'; this.log(t, 'Resuming after the app restarted.'); }
    this.save();
  }

  save() { writeJson(this.file, this.tasks); this.emit('change'); }
  get(id) { return this.tasks.find(t => t.id === id); }
  running() { return this.tasks.filter(t => !TERMINAL.has(t.status)); }
  log(t, msg) {
    t.log = t.log || [];
    t.log.push({ at: Date.now(), msg });
    if (t.log.length > 500) t.log.splice(0, t.log.length - 500);
  }

  create(input) {
    const t = {
      id: `t${Date.now().toString(36)}`,
      title: input.title || String(input.prompt).replace(/\s+/g, ' ').slice(0, 70),
      cwd: input.cwd, prompt: input.prompt,
      mode: input.mode || 'auto', model: input.model || null, effort: input.effort || null,
      branch: !!input.branch, sessionId: input.sessionId || null,
      maxHours: input.maxHours || 10, maxTurns: input.maxTurns || 40, maxSwitches: input.maxSwitches || 6,
      status: 'queued', accountId: null, turns: 0, switches: [], accountsUsed: {}, createdAt: Date.now(),
      startedAt: null, endedAt: null, nextWakeAt: null, log: [], lastText: '', nextPrompt: null,
    };
    if (input.resume) {
      // Continuing a desktop/terminal session that handed off: skip the account it left.
      t.resumedPrompt = true;
      t.nextPrompt = input.resume === 'handoff' ? HANDOFF_CONTINUE : LIMIT_CONTINUE;
      if (input.fromAccountId) {
        const u = this.ctx.usage(input.fromAccountId);
        t.leftAt = { [input.fromAccountId]: { at: Date.now(), resetsAt: (u && u.fiveHourResetsAt) || Date.now() + 5 * 3600000 } };
      }
    }
    this.tasks.unshift(t);
    this.log(t, input.resume ? `Continuing session ${t.sessionId} from a ${input.resume === 'handoff' ? 'handoff' : 'limit stop'}.` : 'Task created.');
    this.save();
    this.start(t.id);
    return t;
  }

  start(id) {
    const t = this.get(id);
    if (!t || this.live.has(id)) return;
    if (TERMINAL.has(t.status) && t.status !== 'stopped') return;
    if (t.status === 'stopped') { t.status = 'queued'; this.log(t, 'Restarted.'); }
    this.live.set(id, { stop: false });
    this.loop(t).catch(e => { t.status = 'failed'; this.log(t, `Runner error: ${e.message}`); this.finish(t); });
  }

  stop(id) {
    const t = this.get(id);
    const l = this.live.get(id);
    if (l) { l.stop = true; if (l.runId) this.ctx.claude.stop(l.runId); if (l.wake) l.wake(); }
    if (t && !TERMINAL.has(t.status)) { t.status = 'stopped'; this.log(t, 'Stopped by you.'); this.finish(t); }
  }

  remove(id) { this.stop(id); this.tasks = this.tasks.filter(t => t.id !== id); this.save(); }

  // Resume every queued task (app start).
  resumeAll() { for (const t of this.tasks) if (t.status === 'queued') this.start(t.id); }

  sleep(t, ms) {
    const l = this.live.get(t.id);
    if (!l || l.stop) return Promise.resolve();
    return new Promise(res => {
      const timer = setTimeout(res, ms);
      if (l) l.wake = () => { clearTimeout(timer); res(); };
    });
  }

  ctxFor(t, excludeId) {
    const usage = {};
    for (const a of this.ctx.accounts()) usage[a.id] = this.ctx.usage(a.id);
    const cur = t.accountId && usage[t.accountId];
    const curAcct = this.ctx.accounts().find(a => a.id === t.accountId);
    return {
      usage,
      pickCtx: {
        now: Date.now(), excludeId, opts: this.ctx.opts(),
        leftAt: t.leftAt || {}, failedAt: t.failedAt || {}, lastUsedAt: this.ctx.lastUsedAt(),
        burnPerHour: cur ? picker.burnRate(cur.samples, Date.now()) : null,
        burnWeight: curAcct ? picker.planWeight(curAcct) : 1,
      },
    };
  }

  // Pick (and verify) an account. Returns the account or null after waiting is decided.
  async chooseAccount(t, excludeId) {
    await this.ctx.refreshUsage();
    for (let attempt = 0; attempt < 4; attempt++) {
      const { usage, pickCtx } = this.ctxFor(t, excludeId);
      const ranked = picker.rank(this.ctx.accounts(), usage, pickCtx);
      const best = ranked.find(r => r.eligible);
      if (!best) return { account: null, wakeAt: picker.nextWakeAt(ranked), ranked };
      if (await this.ctx.authOk(best.account)) return { account: best.account, ranked, score: best };
      (t.failedAt = t.failedAt || {})[best.account.id] = Date.now();
      this.log(t, `${label(best.account)} is not signed in to Claude Code; skipping it.`);
    }
    return { account: null, wakeAt: Date.now() + 15 * 60000, ranked: [] };
  }

  async switchAccount(t, reason, kind) {
    const live = this.live.get(t.id);
    const stopped = () => !live || live.stop;
    const from = this.ctx.accounts().find(a => a.id === t.accountId);
    const fromUsage = from ? this.ctx.usage(from.id) : null;
    if (t.switches.length >= t.maxSwitches) {
      t.status = 'needs-input';
      this.log(t, `Reached the limit of ${t.maxSwitches} account switches for this task; stopping here.`);
      return false;
    }
    if (from) {
      (t.leftAt = t.leftAt || {})[from.id] = { at: Date.now(), resetsAt: fromUsage && fromUsage.fiveHourResetsAt || Date.now() + 5 * 3600000 };
    }
    if (t.branch) await this.checkpoint(t, `checkpoint before switching account (${reason})`);
    for (;;) {
      const pick = await this.chooseAccount(t, t.accountId);
      if (stopped()) return false;
      if (pick.account) {
        const to = pick.account;
        const toUsage = this.ctx.usage(to.id);
        t.switches.push({ at: Date.now(), from: from && from.id, to: to.id, reason, kind,
          fromUsage: snap(fromUsage), toUsage: snap(toUsage), score: pick.score && pick.score.score });
        t.accountId = to.id;
        t.nextPrompt = kind === 'handoff' ? HANDOFF_CONTINUE : LIMIT_CONTINUE;
        this.log(t, `Switched ${from ? label(from) : '—'} → ${label(to)} (${reason}).`);
        this.emit('switch', { taskId: t.id, from: from && from.id, to: to.id, reason });
        this.ctx.notify('Account switched', `${t.title}: ${from ? label(from) : '—'} → ${label(to)} (${reason})`);
        this.writeReport(t);
        return true;
      }
      t.status = 'waiting-limit';
      t.nextWakeAt = pick.wakeAt;
      this.log(t, `No account has room. Waiting until ${new Date(pick.wakeAt).toLocaleString()}.`);
      this.save();
      await this.sleep(t, Math.max(60000, pick.wakeAt - Date.now()));
      if (stopped()) return false;
      t.status = 'running';
      // After a reset the account we left may be best again.
      if (t.leftAt && from && t.leftAt[from.id] && Date.now() >= t.leftAt[from.id].resetsAt) delete t.leftAt[from.id];
    }
  }

  async checkpoint(t, msg) {
    const git = args => new Promise(res => execFile('git', ['-C', t.cwd, ...args], { windowsHide: true, timeout: 60000 }, (e, out, err) => res({ ok: !e, out: String(out), err: String(err || (e && e.message) || '') })));
    const st = await git(['status', '--porcelain']);
    if (!st.ok || !st.out.trim()) return;
    await git(['add', '-A']);
    const c = await git(['commit', '-m', `Claude Switcher: ${msg}`, '--no-verify']);
    this.log(t, c.ok ? `Committed a checkpoint (${msg}).` : `Checkpoint commit failed: ${c.err.slice(0, 200)}`);
  }

  async startBranch(t) {
    const git = args => new Promise(res => execFile('git', ['-C', t.cwd, ...args], { windowsHide: true, timeout: 30000 }, (e, out, err) => res({ ok: !e, out: String(out).trim(), err: String(err || '') })));
    const top = await git(['rev-parse', '--show-toplevel']);
    if (!top.ok) { this.log(t, 'Not a git repository: working without a branch.'); t.branch = false; return; }
    const d = new Date();
    const name = `claude-switcher/${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
    const r = await git(['switch', '-c', name]);
    if (r.ok) { t.branchName = name; this.log(t, `Working on a new branch ${name}.`); }
    else { this.log(t, `Could not create a branch (${r.err.trim().slice(0, 160)}); working on the current branch.`); }
  }

  async loop(t) {
    const l = this.live.get(t.id);
    t.status = 'running';
    t.startedAt = t.startedAt || Date.now();
    this.save();
    if (!fs.existsSync(t.cwd)) { t.status = 'failed'; this.log(t, `Folder not found: ${t.cwd}`); return this.finish(t); }
    if (t.branch && !t.branchName && t.turns === 0) await this.startBranch(t);

    if (!t.accountId || !this.ctx.accounts().some(a => a.id === t.accountId)) {
      t.accountId = null;
      const pick = await this.chooseAccount(t, null);
      if (!pick.account) {
        t.status = 'waiting-limit'; t.nextWakeAt = pick.wakeAt;
        this.log(t, `No account has room. Waiting until ${new Date(pick.wakeAt).toLocaleString()}.`);
        this.save();
        await this.sleep(t, Math.max(60000, pick.wakeAt - Date.now()));
        this.live.delete(t.id);
        if (!l.stop) { t.status = 'queued'; this.start(t.id); }
        return;
      }
      t.accountId = pick.account.id;
      this.log(t, `Starting on ${label(pick.account)}.`);
    }

    let errors = 0, questions = 0, stalls = 0;
    while (!l.stop) {
      if (Date.now() - t.startedAt > t.maxHours * 3600000) { t.status = 'needs-input'; this.log(t, `Reached the ${t.maxHours}-hour limit for this task.`); break; }
      if (t.turns >= t.maxTurns) { t.status = 'needs-input'; this.log(t, `Reached ${t.maxTurns} turns without finishing.`); break; }
      const acct = this.ctx.accounts().find(a => a.id === t.accountId);
      if (!acct) { t.accountId = null; if (!(await this.switchAccount(t, 'account removed', 'limit'))) break; continue; }

      // Don't even start a turn on an account that should be wrapping up.
      const w = picker.needsWrapUp(this.ctx.usage(acct.id), Date.now(), this.ctx.opts(), acct);
      if (w.wrap && t.turns > 0) { if (!(await this.switchAccount(t, w.reason, t.nextPrompt === HANDOFF_CONTINUE ? 'handoff' : 'limit'))) break; continue; }

      const prompt = t.nextPrompt || (t.turns === 0 && !t.resumedPrompt ? t.prompt + SUFFIX : CONTINUE);
      t.nextPrompt = null;
      t.turns++;
      t.status = 'running';
      (t.accountsUsed[acct.id] = t.accountsUsed[acct.id] || { turns: 0 }).turns++;
      this.ctx.markUsed(acct.id);
      this.log(t, `Turn ${t.turns} on ${label(acct)}${t.turns === 1 ? '' : `: ${prompt.slice(0, 80)}…`}`);
      this.save();
      const res = await this.turn(t, acct, prompt);
      if (l.stop) break;

      const text = res.text || '';
      t.lastText = text.slice(-4000);
      const handoff = this.handoffFor(t, acct);
      if (new RegExp(`(^|\\n)\\s*${DONE}\\s*$`).test(text.trim())) {
        t.status = 'done';
        this.log(t, 'Claude reported the task complete.');
        break;
      }
      if (res.limited || isLimitText(res.error)) {
        this.ctx.setLimited(acct.id, res.resetsAt);
        this.log(t, `${label(acct)} hit its usage limit.`);
        if (!(await this.switchAccount(t, 'limit reached', handoff ? 'handoff' : 'limit'))) break;
        continue;
      }
      if (handoff) {
        this.consumeHandoff(handoff);
        if (!handoff.written) this.log(t, 'The session did not write HANDOFF.md; the next account checks where things stand first.');
        if (!(await this.switchAccount(t, handoff.reason || 'near usage limit', handoff.written ? 'handoff' : 'limit'))) break;
        continue;
      }
      if (res.code !== 0 || res.isError) {
        errors++;
        this.log(t, `Turn failed (exit ${res.code}): ${(res.error || '').slice(0, 300)}`);
        if (errors >= 3) {
          (t.failedAt = t.failedAt || {})[acct.id] = Date.now();
          errors = 0;
          if (!(await this.switchAccount(t, 'repeated errors', 'limit'))) break;
          continue;
        }
        await this.sleep(t, 60000 * errors);
        t.nextPrompt = CONTINUE;
        continue;
      }
      errors = 0;
      // A turn where no tool call succeeded made no progress. Two in a row: it is
      // blocked (a hook, a permission, a missing tool), so stop and tell you.
      if (res.toolOk === 0) stalls++; else stalls = 0;
      if (stalls >= 2) { t.status = 'needs-input'; this.log(t, `No progress in two turns in a row; Claude says: ${text.replace(/\s+/g, ' ').slice(0, 300)}`); break; }
      // Claude stopped without finishing. Two question-like stops in a row: it needs you.
      if (/\?\s*$/.test(text.trim())) questions++; else questions = 0;
      if (questions >= 2) { t.status = 'needs-input'; this.log(t, 'Claude is waiting for an answer from you.'); break; }
    }
    if (l.stop && !TERMINAL.has(t.status)) t.status = 'stopped';
    if (t.branch && t.branchName) await this.checkpoint(t, `end of task (${t.status})`);
    this.finish(t);
  }

  // One headless turn. Resolves { code, text, error, isError, limited, resetsAt }.
  turn(t, acct, prompt) {
    const l = this.live.get(t.id);
    this.ctx.prepare(acct);
    return new Promise(resolve => {
      let text = '', result = null, limited = false, resetsAt = null, wrapSeenAt = null, toolOk = 0, toolErr = 0;
      const onEvent = ev => {
        if (ev.type === 'system' && ev.subtype === 'init' && ev.session_id) {
          if (t.sessionId !== ev.session_id) { t.sessionId = ev.session_id; this.save(); }
        } else if (ev.type === 'rate_limit_event' && ev.rate_limit_info) {
          const info = ev.rate_limit_info;
          this.ctx.setLive(acct.id, info);
          if (info.status && info.status !== 'allowed' && info.status !== 'allowed_warning') { limited = true; resetsAt = info.resetsAt ? info.resetsAt * 1000 : null; }
        } else if (ev.type === 'user' && ev.message && Array.isArray(ev.message.content)) {
          for (const c of ev.message.content) if (c.type === 'tool_result') { if (c.is_error) toolErr++; else toolOk++; }
        } else if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
          for (const c of ev.message.content) if (c.type === 'text' && c.text) text = c.text;
        } else if (ev.type === 'result') {
          result = ev;
          if (typeof ev.result === 'string' && ev.result) text = ev.result;
        }
      };
      // If the account is asked to wrap up but the session keeps going for
      // 15 minutes, stop it: the next account continues from the transcript.
      const watch = setInterval(() => {
        const ws = this.ctx.wrapState(acct.id);
        if (ws && ws.wrap) {
          wrapSeenAt = wrapSeenAt || Date.now();
          if (Date.now() - wrapSeenAt > 15 * 60000 && l.runId) { this.log(t, 'Session did not stop after the wrap-up request; stopping it.'); limited = true; this.ctx.claude.stop(l.runId); }
        }
      }, 30000);
      l.runId = this.ctx.claude.run(this.ctx.userData, acct, {
        cwd: t.cwd, sessionId: t.sessionId, prompt, permissionMode: t.mode, model: t.model, effort: t.effort,
        env: { CLAUDE_SWITCHER_TASK: t.id },
      }, onEvent, ({ code, stderr }) => {
        clearInterval(watch);
        l.runId = null;
        const isError = !!(result && result.is_error);
        const error = isError ? (result.result || result.subtype || stderr) : (code !== 0 ? stderr : '');
        if (isLimitText(error)) limited = true;
        resolve({ code, text, error, isError, limited, resetsAt, toolOk, toolErr });
      });
      if (!l.runId) { clearInterval(watch); resolve({ code: -1, text: '', error: 'Could not start Claude Code.', isError: true }); }
    });
  }

  handoffFor(t, acct) {
    if (!t.sessionId) return null;
    const f = path.join(this.ctx.handoffDir, `${t.sessionId}.json`);
    const h = readJson(f, null);
    if (!h || h.consumedAt || h.accountId !== acct.id) return null;
    let written = false;
    try { written = fs.statSync(path.join(t.cwd, 'HANDOFF.md')).mtimeMs >= h.at - 1000; } catch {}
    return { ...h, file: f, written };
  }

  consumeHandoff(h) {
    const { file, written, ...rest } = h;
    writeJson(file, { ...rest, consumedAt: Date.now(), consumedBy: 'switcher-task' });
  }

  finish(t) {
    t.endedAt = t.endedAt || (TERMINAL.has(t.status) ? Date.now() : null);
    this.live.delete(t.id);
    this.writeReport(t);
    this.save();
    if (TERMINAL.has(t.status)) {
      const msg = { done: 'finished', failed: 'failed', stopped: 'was stopped', 'needs-input': 'needs you' }[t.status];
      this.ctx.notify(`Task ${msg}`, t.title);
    }
  }

  writeReport(t) {
    const acc = id => this.ctx.accounts().find(a => a.id === id);
    const lines = [
      `# ${t.title}`, '',
      `- **Status:** ${t.status}`,
      `- **Folder:** ${t.cwd}`,
      t.branchName ? `- **Branch:** ${t.branchName}` : null,
      `- **Session:** ${t.sessionId || '—'} (resume it in the desktop app or with \`claude --resume ${t.sessionId || '<id>'}\`)`,
      `- **Started:** ${t.startedAt ? new Date(t.startedAt).toLocaleString() : '—'}`,
      `- **Ended:** ${t.endedAt ? new Date(t.endedAt).toLocaleString() : '—'}`,
      `- **Turns:** ${t.turns}`, '',
      '## Accounts used',
      ...Object.entries(t.accountsUsed).map(([id, v]) => `- ${acc(id) ? label(acc(id)) : id}: ${v.turns} turn(s)`), '',
      '## Switches',
      ...(t.switches.length ? t.switches.map(s => `- ${new Date(s.at).toLocaleTimeString()}: ${s.from && acc(s.from) ? label(acc(s.from)) : '—'} → ${acc(s.to) ? label(acc(s.to)) : s.to} — ${s.reason} ` +
        `(before: ${fmt(s.fromUsage)}; next: ${fmt(s.toUsage)}${s.kind === 'handoff' ? '; handoff written' : '; no handoff'})`) : ['- none']), '',
      '## Prompt', '', t.prompt, '',
      '## Last message from Claude', '', t.lastText || '—', '',
      '## Log',
      ...t.log.map(e => `- ${new Date(e.at).toLocaleString()}: ${e.msg}`),
    ].filter(x => x !== null);
    try { fs.writeFileSync(path.join(this.reportDir, `${t.id}.md`), lines.join('\n')); } catch {}
  }

  reportPath(id) { return path.join(this.reportDir, `${id}.md`); }
}

const pad = n => String(n).padStart(2, '0');
const label = a => a.email || a.label;
const snap = u => (u ? { fiveHour: u.fiveHour, sevenDay: u.sevenDay } : null);
const fmt = u => (u && typeof u.fiveHour === 'number' ? `5-hour ${u.fiveHour}%, weekly ${u.sevenDay}%` : 'usage unknown');

module.exports = { Runner, DONE, prompts: { SUFFIX, CONTINUE, HANDOFF_CONTINUE, LIMIT_CONTINUE } };
