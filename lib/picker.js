// Chooses which account should take over work, and decides when the current one
// must wrap up. Pure functions: the inputs are plain snapshots, so this is
// unit-tested in test/picker.test.js.
//
// usage snapshot per account: { fiveHour, sevenDay (0-100), fiveHourResetsAt,
//   sevenDayResetsAt (ms epoch), updatedAt, samples: [{ at, fiveHour, sevenDay }] }

const DEFAULTS = {
  wrapAtFive: 95,      // start wrap-up at this % of the 5-hour window
  wrapAtWeek: 95,      // ...or at this % of the weekly window (older setups: wrapAt for both)
  wrapMinutesLeft: 10, // ...or when the burn rate says the limit is this close
  excludeAt: 90,       // never switch onto an account at or above this %
  minDwellMin: 30,     // stay this long on an account before leaving it (unless forced)
  failCooldownMin: 15, // skip an account this long after a failed switch/turn
  staleMin: 20,        // usage older than this is treated as unknown
};

const PLAN_WEIGHT = { free: 0.2, pro: 1, max: 5, max5: 5, max20: 20, team: 1.25, enterprise: 2 };

function planWeight(acct) {
  if (typeof acct.planWeight === 'number' && acct.planWeight > 0) return acct.planWeight;
  return PLAN_WEIGHT[String(acct.plan || 'pro').toLowerCase().replace(/\s+/g, '')] || 1;
}

const num = v => (typeof v === 'number' && isFinite(v) ? v : null);

// %/hour the 5-hour window rose over the last `windowMin` minutes (null if unknown).
function burnRate(samples, now, windowMin = 45) {
  if (!samples || samples.length < 2) return null;
  const recent = samples.filter(s => now - s.at <= windowMin * 60000 && num(s.fiveHour) != null);
  if (recent.length < 2) return null;
  const a = recent[0], b = recent[recent.length - 1];
  const hours = (b.at - a.at) / 3600000;
  if (hours < 1 / 60) return null;
  const d = b.fiveHour - a.fiveHour;
  if (d < 0) return null; // window reset in between
  return d / hours;
}

// Minutes until the 5-hour window hits 100% at the current burn rate.
function minutesToLimit(u, now) {
  const rate = burnRate(u.samples, now);
  if (!rate || rate <= 0 || num(u.fiveHour) == null) return null;
  return ((100 - u.fiveHour) / rate) * 60;
}

// The hand-off limits for one account, per window: its own (acct.wrapAtFive,
// acct.wrapAtWeek; an older acct.wrapAt counts for both) or the defaults.
// An account is not chosen within 5 points of a limit, nor above excludeAt.
// Defaults, with an older single wrapAt standing in for both windows.
const withDefaults = (opts = {}) => ({ ...DEFAULTS, ...(opts && opts.wrapAt != null ? { wrapAtFive: opts.wrapAt, wrapAtWeek: opts.wrapAt } : {}), ...(opts || {}) });
const pct = v => { const n = num(v); return n != null && n > 0 && n <= 100 ? n : null; };
function accountOpts(acct, o) {
  const a = acct || {};
  const five = pct(a.wrapAtFive) ?? pct(a.wrapAt) ?? pct(o.wrapAtFive) ?? pct(o.wrapAt) ?? 95;
  const week = pct(a.wrapAtWeek) ?? pct(a.wrapAt) ?? pct(o.wrapAtWeek) ?? pct(o.wrapAt) ?? 95;
  return { ...o, wrapAtFive: five, wrapAtWeek: week, excludeFive: Math.min(o.excludeAt, five - 5), excludeWeek: Math.min(o.excludeAt, week - 5) };
}

// Should the account running work start wrapping up now?
function needsWrapUp(u, now = Date.now(), opts = {}, acct = null) {
  const o = accountOpts(acct, withDefaults(opts));
  if (!u) return { wrap: false };
  const five = num(u.fiveHour), seven = num(u.sevenDay);
  if (u.limited) return { wrap: true, reason: 'limit reached' };
  if ((five ?? 0) >= o.wrapAtFive) return { wrap: true, reason: `5-hour usage ${five}%` };
  if ((seven ?? 0) >= o.wrapAtWeek) return { wrap: true, reason: `weekly usage ${seven}%` };
  const mins = minutesToLimit(u, now);
  if (mins != null && mins <= o.wrapMinutesLeft) return { wrap: true, reason: `about ${Math.round(mins)} min of 5-hour usage left` };
  return { wrap: false };
}

// Score every account. Returns [{ account, eligible, reason, score, detail }], best first.
function rank(accounts, usageById, ctx = {}) {
  const o = withDefaults(ctx.opts);
  const now = ctx.now || Date.now();
  const out = [];
  for (const a of accounts) {
    const u = usageById[a.id] || null;
    const ao = accountOpts(a, o);
    const r = { account: a, eligible: false, score: 0, reason: '', detail: {} };
    out.push(r);
    if (a.disabled) { r.reason = 'turned off'; continue; }
    if (a.codeSignedIn === false) { r.reason = 'Claude Code not signed in'; continue; }
    if (a.wrapForced) { r.reason = 'wrap-up requested'; continue; }
    if (ctx.excludeId && a.id === ctx.excludeId) { r.reason = 'current account'; continue; }
    const failedAt = (ctx.failedAt || {})[a.id];
    if (failedAt && now - failedAt < o.failCooldownMin * 60000) { r.reason = 'failed recently'; continue; }
    if (!u || num(u.fiveHour) == null || num(u.sevenDay) == null) { r.reason = 'usage unknown'; r.unknown = true; continue; }
    const stale = u.updatedAt && now - u.updatedAt > o.staleMin * 60000;
    if (u.limited && (!u.limitedUntil || u.limitedUntil > now)) { r.reason = 'limit reached'; r.resumeAt = u.limitedUntil || u.fiveHourResetsAt; continue; }

    // A window past its reset time is fresh again.
    const five = u.fiveHourResetsAt && u.fiveHourResetsAt <= now ? 0 : u.fiveHour;
    const seven = u.sevenDayResetsAt && u.sevenDayResetsAt <= now ? 0 : u.sevenDay;
    if (five >= ao.excludeFive) { r.reason = `5-hour usage ${five}%`; r.resumeAt = u.fiveHourResetsAt; continue; }
    if (seven >= ao.excludeWeek) { r.reason = `weekly usage ${seven}%`; r.resumeAt = u.sevenDayResetsAt; continue; }
    // Don't bounce back onto the account we just left until its 5-hour window resets.
    const left = (ctx.leftAt || {})[a.id];
    if (left && u.fiveHourResetsAt && left.resetsAt && u.fiveHourResetsAt <= left.resetsAt && now < left.resetsAt) {
      r.reason = 'just switched away from it'; r.resumeAt = left.resetsAt; continue;
    }

    // 1. headroom per window, with a soon-to-reset 5-hour window counted as nearly fresh
    let room5 = 100 - five;
    if (u.fiveHourResetsAt && u.fiveHourResetsAt > now) {
      const minsToReset = (u.fiveHourResetsAt - now) / 60000;
      room5 += (100 - room5) * Math.max(0, 1 - minsToReset / 300);
    }
    const room7 = 100 - seven;
    const room = Math.min(room5, room7);
    // 2. plan size
    const weight = planWeight(a);
    let score = room * weight;
    // 3. use-it-or-lose-it: weekly window resetting soon
    let bonus = 0;
    if (u.sevenDayResetsAt && u.sevenDayResetsAt > now) {
      const h = (u.sevenDayResetsAt - now) / 3600000;
      bonus = h <= 24 ? 0.10 : h <= 48 ? 0.05 : 0;
    }
    score *= 1 + bonus;
    // 4. will it last? (uses the task's burn rate if known)
    let fit = 1;
    if (ctx.burnPerHour && ctx.burnPerHour > 0) {
      // burnPerHour is % of the current account's window; convert via plan weights.
      const hoursLeft = (room * weight) / (ctx.burnPerHour * (ctx.burnWeight || 1));
      if (hoursLeft < 0.5) fit = 0.5;
    }
    score *= fit;
    if (stale) score *= 0.9;
    // 5. pinned order: lower tier is always preferred
    const tier = num(a.tier) ?? 1;
    Object.assign(r, { eligible: true, score: Math.round(score * 10) / 10, tier, detail: { five, seven, room5: Math.round(room5), room7, weight, bonus, fit, stale: !!stale } });
  }
  out.sort((x, y) => (y.eligible - x.eligible) || ((x.tier ?? 1) - (y.tier ?? 1)) || (y.score - x.score) ||
    (((ctx.lastUsedAt || {})[x.account.id] || 0) - ((ctx.lastUsedAt || {})[y.account.id] || 0)));
  // Near-ties (within 5%): prefer the account idle longest.
  if (out.length > 1 && out[0].eligible && out[1].eligible && out[0].tier === out[1].tier) {
    const [p, q] = out;
    if (q.score >= p.score * 0.95) {
      const lu = ctx.lastUsedAt || {};
      if ((lu[q.account.id] || 0) < (lu[p.account.id] || 0)) { out[0] = q; out[1] = p; }
    }
  }
  return out;
}

function pickBest(accounts, usageById, ctx = {}) {
  const ranked = rank(accounts, usageById, ctx);
  return ranked[0] && ranked[0].eligible ? ranked[0] : null;
}

// When nobody is eligible: the earliest time one might be.
function nextWakeAt(ranked, now = Date.now()) {
  const times = ranked.map(r => r.resumeAt).filter(t => t && t > now);
  return times.length ? Math.min(...times) + 60000 : now + 15 * 60000;
}

module.exports = { accountOpts, DEFAULTS, rank, pickBest, needsWrapUp, burnRate, minutesToLimit, nextWakeAt, planWeight };
