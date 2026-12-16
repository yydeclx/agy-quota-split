import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import manifest from '../plugin.json' with { type: 'json' };
import { createResetMonitor, parseResetStatus } from '../src/reset-monitor.mjs';
import { createWeeklyActivationMonitor } from '../src/weekly-activation.mjs';

const minute = 60_000;
const start = Date.parse('2026-12-03T09:00:00Z');
const source = id => ({ url: `https://x.com/test/status/${id}` });
const reset = (id, at) => ({ id, announced_at: new Date(at).toISOString(), source: source(id), models: ['gemini'], plans: ['all'] });
const payload = (latest, scheduled = null, watch = null) => ({ meta: { api_version: 'v1' }, data: {
  latest_reset: latest, scheduled_reset: scheduled, active_watch: watch
} });
const old = reset('1234567890', start - minute);

function fixture(t) {
  const ledgerDir = mkdtempSync(join(tmpdir(), 'agy-reset-test-'));
  t.after(() => rmSync(ledgerDir, { recursive: true, force: true }));
  let now = start;
  let data = payload(old);
  let requests = 0;
  const monitor = () => createResetMonitor({ ledgerDir, clock: () => now, fetchStatus: async (url, options) => {
    assert.equal(url, 'https://agyresets.com/api/v1/status');
    assert.equal(options.body, undefined);
    assert.equal(options.headers['User-Agent'], `AgyQuotaSplit/${manifest.version}`);
    requests++;
    if (data instanceof Error) throw data;
    return { ok: true, json: async () => data };
  } });
  return { monitor, advance: ms => { now += ms; }, set: value => { data = value; }, requests: () => requests };
}

test('first poll seeds history and concurrent callers share a single request', async t => {
  const f = fixture(t), m = f.monitor();
  assert.equal(m.snapshot().state, 'waiting');
  await Promise.all([m.refresh(), m.refresh(), m.refresh()]);
  assert.equal(f.requests(), 1);
  assert.equal(m.snapshot().latest.scope, 'Gemini · 全员');
  assert.equal(m.peekNotice(), null);
  await m.refresh();
  assert.equal(f.requests(), 1);
});

test('new reset raises one notice and is not replayed after a restart', async t => {
  const f = fixture(t), m = f.monitor();
  await m.refresh();
  f.advance(minute);
  f.set(payload(reset('1234567891', start + 30_000)));
  await m.refresh();
  assert.equal(m.peekNotice()?.id, '1234567891');
  m.consumeNotice(m.peekNotice());
  assert.equal(m.peekNotice(), null);
  f.advance(minute);
  const afterRestart = f.monitor();
  await afterRestart.refresh();
  assert.equal(afterRestart.peekNotice(), null);
  assert.equal(afterRestart.snapshot().latest.id, '1234567891');
});

test('watch is marked as a signal, expires, and can progress to a scheduled notice', async t => {
  const f = fixture(t), m = f.monitor();
  await m.refresh();
  const id = '1234567891';
  const watch = { observed_at: new Date(start + 30_000).toISOString(), expires_at: new Date(start + 2 * minute).toISOString(), level: 'strong', source: source(id) };
  f.advance(minute); f.set(payload(old, null, watch));
  await m.refresh();
  assert.equal(m.peekNotice()?.type, 'watch');
  assert.equal(m.snapshot().watch.level, 'strong');
  f.advance(minute);
  assert.equal(m.peekNotice(), null);
  assert.equal(m.snapshot().watch, null);
  f.set(payload(old, reset(id, start + 30_000), null));
  await m.refresh();
  assert.equal(m.peekNotice()?.type, 'scheduled');
});

test('failure preserves last-success time and backs off while stale results remain readable', async t => {
  const f = fixture(t), m = f.monitor();
  await m.refresh();
  f.set(new Error('offline'));
  f.advance(minute); await m.refresh();
  assert.equal(m.snapshot().state, 'cached');
  assert.equal(m.snapshot().checkedAt, start);
  f.advance(minute); await m.refresh();
  f.advance(minute); await m.refresh();
  assert.equal(f.requests(), 3);
  f.advance(3 * minute);
  assert.equal(m.snapshot().state, 'stale');
  assert.equal(m.snapshot().latest.id, old.id);
  f.set(payload(old)); await m.refresh();
  assert.equal(m.snapshot().state, 'fresh');
});

test('untrusted announcement links and malformed responses cannot replace good data', () => {
  assert.throws(() => parseResetStatus(payload({ ...old, source: { url: 'https://x.com.evil.test/test/status/1234567890' } })), /Invalid reset event/);
  assert.throws(() => parseResetStatus({ data: { latest_reset: old } }), /Invalid AGY Resets/);
  assert.equal(parseResetStatus(payload(old)).latest.url, source(old.id).url);
});

const week = 7 * 24 * 60 * minute;
const account = (name, pools = [], isManaged = true) => ({ email: `${name}@example.invalid`, alias: name, isManaged, pools });
const weekly = (pool, resetTimeMs, fractionAtMs = start) => ({
  pool, poolLabel: pool, weekly: { resetTimeMs, fractionAtMs }
});

function activationFixture(t) {
  const ledgerDir = mkdtempSync(join(tmpdir(), 'agy-activation-test-'));
  t.after(() => rmSync(ledgerDir, { recursive: true, force: true }));
  let now = start;
  const create = () => createWeeklyActivationMonitor({ ledgerDir, clock: () => now });
  let monitor = create();
  const report = (accounts, event) => {
    const input = { accounts: structuredClone(accounts) };
    monitor.update(input, event);
    return monitor.decorate(input).accounts;
  };
  return {
    advance: ms => { now += ms; },
    restart: () => { monitor = create(); },
    report,
    update: (accounts, event) => report(accounts, event).map(a => a.weeklyActivation?.type ?? null),
    confirm: (email, id) => monitor.confirm(email, id),
    peek: () => monitor.peekNotice(),
    consume: () => monitor.consumeNotice(monitor.peekNotice())
  };
}

test('weekly clock crossing marks only the tracked account and persists alert delivery across a restart', t => {
  const f = activationFixture(t);
  const known = account('First', [weekly('gemini', start + minute)]);
  const expiredArchive = account('Archived', [weekly('gemini', start - minute)], false);
  const unknown = account('Unknown', [weekly('gemini', null)]);
  assert.deepEqual(f.update([known, expiredArchive, unknown]), [null, null, null]);
  f.advance(minute);
  assert.deepEqual(f.update([known, expiredArchive, unknown]), ['weekly-account', null, null]);
  assert.match(f.peek().detail, /First/);
  f.consume();
  f.restart();
  assert.deepEqual(f.update([account('First'), expiredArchive, unknown]), ['weekly-account', null, null]);
  assert.equal(f.peek(), null);
  assert.deepEqual(f.update([account('First', [weekly('gemini', start + minute + week, start + minute)])]), [null]);
});

test('new all-user reset marks the entire saved roster and only a fresh matching weekly clock clears it', t => {
  const f = activationFixture(t);
  const stale = account('First', [weekly('gemini', start + 2 * minute)]);
  const empty = account('Second');
  f.update([stale, empty]);
  f.advance(minute);
  const event = { type: 'reset', id: 'new-global', at: start + 30_000, models: ['gemini'], plans: ['all'], scope: 'Gemini · 全员' };
  assert.deepEqual(f.update([stale, empty], event), ['weekly-all', 'weekly-all']);
  assert.match(f.peek().detail, /2 个账户/);
  f.consume();
  f.restart();
  f.advance(minute);
  const unrelated = account('Second', [weekly('claude', start + week + minute, start + minute)]);
  assert.deepEqual(f.update([stale, unrelated], event), ['weekly-all', 'weekly-all']);
  assert.equal(f.peek(), null);

  const resumed = account('First', [weekly('gemini', start + week + minute, start + minute)]);
  const oldFutureClock = account('Second', [weekly('gemini', start + week - minute, start + minute)]);
  assert.deepEqual(f.update([resumed, oldFutureClock], event), [null, 'weekly-all']);
  assert.deepEqual(f.update([resumed, account('Second', [weekly('gemini', start + week + 2 * minute, start + 2 * minute)])], event), [null, null]);
});

test('prior history, previews, non-weekly and limited-scope announcements do not mark the roster', t => {
  const f = activationFixture(t);
  const saved = [account('First')];
  const event = { type: 'reset', id: 'all-reset', at: start - minute, models: ['all'], plans: ['all'], kind: 'weekly' };
  assert.deepEqual(f.update(saved, event), [null]);
  f.advance(2 * minute);
  for (const change of [{ type: 'scheduled' }, { type: 'watch' }, { kind: 'rate_limit' }, { plans: ['paid'] }, { at: start + 3 * minute }]) {
    assert.deepEqual(f.update(saved, { ...event, at: start + minute, ...change }), [null]);
    assert.equal(f.peek(), null);
  }
});

test('manual activation starts a durable estimate, retries are idempotent, and a new real clock replaces it', t => {
  const f = activationFixture(t);
  const input = [account('First', [weekly('gemini', start + minute)])];
  f.advance(minute);
  const [due] = f.report(input);
  assert.throws(() => f.confirm(due.email, 'stale-id'), /状态已更新/);
  f.confirm(due.email, due.weeklyActivation.id);
  f.advance(minute);
  f.confirm(due.email, due.weeklyActivation.id);
  f.restart();
  const [estimated] = f.report(input);
  assert.equal(estimated.weeklyActivation, undefined);
  assert.equal(estimated.weeklyEstimates[0].resetTimeMs, start + minute + week);
  assert.equal(estimated.pools[0].weekly.resetTimeMs, start + minute);
  assert.equal(f.peek(), null);
  const realReset = start + week - 2 * minute;
  const [real] = f.report([account('First', [weekly('gemini', realReset, start + 2 * minute)])]);
  assert.equal(real.weeklyActivation, undefined);
  assert.deepEqual(real.weeklyEstimates, []);
  assert.equal(real.pools[0].weekly.resetTimeMs, realReset);
});

test('a manual estimate expires and a new all-user reset takes priority over an older estimate', t => {
  const f = activationFixture(t);
  const input = [account('First', [weekly('gemini', start + minute)])];
  f.advance(minute);
  const [due] = f.report(input);
  f.confirm(due.email, due.weeklyActivation.id);
  f.advance(week);
  assert.deepEqual(f.update(input), ['weekly-account']);
  assert.equal(f.peek().at, start + minute + week);
  const [ended] = f.report(input);
  f.confirm(ended.email, ended.weeklyActivation.id);
  f.advance(2 * minute);
  const all = { type: 'reset', id: 'new-all', at: start + week + 2 * minute, plans: ['all'], models: ['gemini'] };
  const [pending] = f.report(input, all);
  assert.equal(pending.weeklyActivation.type, 'weekly-all');
  assert.deepEqual(pending.weeklyEstimates, []);
  assert.throws(() => f.confirm(pending.email, ended.weeklyActivation.id), /状态已更新/);
});

test('manual confirmation after a scoped all-user reset can start a timer without a local sample', t => {
  const f = activationFixture(t);
  const input = [account('First'), account('Second')];
  f.report(input);
  f.advance(minute);
  const all = { type: 'reset', id: 'new-all', at: start + minute, plans: ['all'], models: ['gemini'] };
  const [pending] = f.report(input, all);
  assert.equal(pending.weeklyActivation.type, 'weekly-all');
  f.confirm(pending.email, pending.weeklyActivation.id);
  const [first, second] = f.report(input, all);
  assert.equal(first.weeklyActivation, undefined);
  assert.deepEqual(first.weeklyEstimates, [{ pool: 'gemini', poolLabel: 'Gemini', resetTimeMs: start + minute + week }]);
  assert.equal(second.weeklyActivation.type, 'weekly-all');
});
