import { join } from 'node:path';
import { readJson, withLedgerLock, writeJsonAtomic } from './ledger-storage.mjs';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const NOTICE_MAX_AGE_MS = WEEK_MS / 7;
const modelPools = { gemini: 'gemini', neon: 'gemini', argon: 'argon', 'claude/gpt': 'claude', claude: 'claude', gpt: 'claude' };
const poolLabels = new Map([['gemini', 'Gemini'], ['argon', 'Gemini Argon'], ['claude', 'Claude / GPT']]);
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const deadline = entry => Number.isFinite(entry.confirmedAt) ? entry.confirmedAt + WEEK_MS : entry.at;

function accountClocks(state, email) {
  return Object.hasOwn(state.clocks, email) ? state.clocks[email] : {};
}

function globalReset(event, after, now) {
  if (event?.type !== 'reset' || event.kind === 'rate_limit' || !Number.isFinite(event.at) ||
      event.at <= after || event.at > now || !event.plans?.some(plan => plan.toLowerCase() === 'all')) return null;
  const models = (event.models || []).map(model => model.toLowerCase());
  const anyPool = models.includes('all');
  const pools = [...new Set(models.flatMap(model => Object.hasOwn(modelPools, model) ? [modelPools[model]] : []))];
  if (!anyPool && !pools.length && event.kind !== 'weekly') return null;
  return { id: event.id, at: event.at, scope: event.scope, url: event.url, pools, anyPool: anyPool || pools.length === 0,
    pending: [], notified: false };
}

function covers(reset, pool) {
  return reset.anyPool || reset.pools.includes(pool);
}

function displayName(account) {
  return account.alias || account.email.split('@')[0];
}

function updateState(previous, accounts, event, now) {
  const fresh = globalReset(event, previous.global?.at ?? previous.startedAt, now);
  const global = fresh || previous.global;
  const globalPending = new Set(fresh ? accounts.map(account => account.email) : global?.pending);
  const clocks = Object.fromEntries(accounts.map(account => {
    const entries = new Map(Object.entries(accountClocks(previous, account.email)));
    if (fresh) {
      for (const [pool, entry] of entries) {
        if (entry.confirmedAt <= fresh.at && (!pool || covers(fresh, pool))) {
          const { confirmedAt, ...baseline } = entry;
          if (baseline.at > 0) entries.set(pool, baseline);
          else entries.delete(pool);
        }
      }
    }
    for (const { pool, poolLabel, weekly } of account.pools) {
      const at = weekly?.resetTimeMs;
      const sampledAt = weekly?.fractionAtMs || weekly?.sampledAtMs || weekly?.lastAtMs || 0;
      const prior = entries.get(pool);
      if (!Number.isFinite(at) || at <= 0 || (prior && sampledAt < prior.sampledAt)) continue;
      if (prior?.confirmedAt && (at === prior.at || at <= prior.confirmedAt || sampledAt < prior.confirmedAt)) continue;
      const generic = entries.get('');
      if (generic?.confirmedAt && at > generic.confirmedAt && sampledAt >= generic.confirmedAt) entries.delete('');
      if (globalPending.has(account.email) && covers(global, pool) && at > now && sampledAt >= global.at &&
          (at - WEEK_MS >= global.at || (prior && at > prior.at && prior.sampledAt < global.at))) {
        globalPending.delete(account.email);
      }
      entries.set(pool, { at, sampledAt, label: poolLabel, notified: at === prior?.at && prior.notified });
    }
    return [account.email, Object.fromEntries(entries)];
  }));
  const pending = accounts.filter(account => globalPending.has(account.email)).map(account => account.email);
  return { ...previous, clocks, global: global && { ...global, pending } };
}

function expiredClocks(state, email, now) {
  const global = state.global;
  const waitingForGlobal = global?.pending.includes(email);
  return Object.entries(accountClocks(state, email)).filter(([pool, entry]) =>
    deadline(entry) <= now && !(waitingForGlobal && covers(global, pool)));
}

function pendingActivation(state, email, now) {
  const expired = expiredClocks(state, email, now);
  const global = state.global?.pending.includes(email) ? state.global : null;
  if (!global && !expired.length) return null;
  const id = JSON.stringify([global?.id, expired.map(([pool, entry]) => [pool, deadline(entry)])]);
  return global ? { type: 'weekly-all', scope: global.scope, id }
    : { type: 'weekly-account', pools: expired.map(([, entry]) => entry.label), id };
}

export function createWeeklyActivationMonitor({ ledgerDir, clock = Date.now }) {
  const path = join(ledgerDir, 'weekly-activation.json');
  const initial = { version: 1, startedAt: clock(), clocks: {}, global: null };
  const read = () => readJson(path, null, value => value?.version === 1 && Number.isFinite(value.startedAt) &&
    record(value.clocks) && Object.values(value.clocks).every(pools => record(pools) &&
      Object.values(pools).every(entry => Number.isFinite(entry?.at) && Number.isFinite(entry.sampledAt) &&
        (entry.confirmedAt === undefined || Number.isFinite(entry.confirmedAt)))) &&
    (value.global === null || (record(value.global) && Number.isFinite(value.global.at) &&
      Array.isArray(value.global.pending) && Array.isArray(value.global.pools))));
  let state = initial;
  let accounts = [];

  function update(report, publicEvent) {
    if (!report) return;
    accounts = report.accounts.filter(account => account.isManaged);
    const now = clock();
    const saved = read();
    state = saved || initial;
    const next = updateState(state, accounts, publicEvent, now);
    if (saved && JSON.stringify(next) === JSON.stringify(saved)) return;
    state = withLedgerLock(path, () => {
      const current = read() || initial;
      const updated = updateState(current, accounts, publicEvent, now);
      if (!saved || JSON.stringify(updated) !== JSON.stringify(current)) writeJsonAtomic(path, updated);
      return updated;
    });
  }

  function decorate(report) {
    const now = clock();
    for (const account of report.accounts) {
      if (!account.isManaged) continue;
      const pending = pendingActivation(state, account.email, now);
      if (pending) account.weeklyActivation = pending;
      else delete account.weeklyActivation;
      account.weeklyEstimates = Object.entries(accountClocks(state, account.email))
        .filter(([, entry]) => entry.confirmedAt && deadline(entry) > now)
        .map(([pool, entry]) => ({ pool, poolLabel: entry.label, resetTimeMs: deadline(entry) }));
    }
    return report;
  }

  function confirm(email, id) {
    const account = accounts.find(item => item.email === email);
    if (!account) throw new Error('该账号不在本机额度列表中');
    state = withLedgerLock(path, () => {
      const current = read() || state;
      const now = clock();
      const pending = pendingActivation(current, email, now);
      if (!pending) return current;
      if (pending.id !== id) throw new Error('该账号的重置状态已更新，请刷新后再确认');
      const entries = new Map(Object.entries(accountClocks(current, email)));
      const targets = new Set(expiredClocks(current, email, now).map(([pool]) => pool));
      if (pending.type === 'weekly-all') {
        const global = current.global;
        const pools = global.anyPool ? [...entries.keys(), ...account.pools.filter(pool => pool.weekly).map(pool => pool.pool)] : global.pools;
        for (const pool of pools.length ? pools : ['']) targets.add(pool);
        global.pending = global.pending.filter(item => item !== email);
      }
      for (const pool of targets) {
        const baseline = entries.get(pool) || { at: 0, sampledAt: 0,
          label: account.pools.find(item => item.pool === pool)?.poolLabel || poolLabels.get(pool) || '周额度' };
        entries.set(pool, { ...baseline, confirmedAt: now, notified: false });
      }
      current.clocks[email] = Object.fromEntries(entries);
      writeJsonAtomic(path, current);
      return current;
    });
  }

  function peekNotice() {
    const now = clock();
    const global = state.global;
    if (global?.pending.length && !global.notified && now - global.at <= NOTICE_MAX_AGE_MS) {
      return { type: 'weekly-all', id: global.id, at: global.at, url: global.url,
        title: '全体额度重置已公告',
        detail: `${global.scope ? `${global.scope} · ` : ''}还有 ${global.pending.length} 个账户待激活。请逐个登录使用一次，启动新的周倒计时。` };
    }
    const entries = accounts.flatMap(account => expiredClocks(state, account.email, now)
      .filter(([, entry]) => !entry.notified && now - deadline(entry) <= NOTICE_MAX_AGE_MS)
      .map(([pool, entry]) => ({ email: account.email, label: displayName(account), pool, at: deadline(entry) })));
    if (!entries.length) return null;
    const names = [...new Set(entries.map(entry => entry.label))];
    const who = names.length === 1 ? names[0] : `${new Set(entries.map(entry => entry.email)).size} 个账户`;
    const at = Math.max(...entries.map(entry => entry.at));
    return { type: 'weekly-account', id: entries.map(({ email, pool, at }) => `${email}:${pool}:${at}`).join('|'), at, entries,
      title: '有周额度待激活', detail: `${who}的周倒计时已结束。请切换到相应账户使用一次，启动新的周倒计时。` };
  }

  function consumeNotice(notice) {
    state = withLedgerLock(path, () => {
      const current = read() || state;
      if (notice.type === 'weekly-all' && notice.id === current.global?.id) current.global.notified = true;
      for (const { email, pool, at } of notice.entries || []) {
        const pools = Object.hasOwn(current.clocks, email) ? current.clocks[email] : null;
        const entry = pools && Object.hasOwn(pools, pool) ? pools[pool] : null;
        if (entry && deadline(entry) === at) entry.notified = true;
      }
      writeJsonAtomic(path, current);
      return current;
    });
  }

  return { update, decorate, confirm, peekNotice, consumeNotice };
}
