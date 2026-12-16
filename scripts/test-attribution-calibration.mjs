import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildQuotaReport, formatSummaryText } from '../src/engine.mjs';
import { allocateDebits, calibratePoolCapacity } from '../src/attribution-calibration.mjs';

const MINUTE = 60_000;
const FIVE_HOURS = 300 * MINUTE;
const WEEK = 7 * 24 * 60 * MINUTE;
const EMAIL = 'quota-fixture@example.invalid';
const START = Date.UTC(2026, 10, 9);
const point = (atMs, fraction, count, cost) => ({
  atMs, fraction, observedRequests: count, observedTokens: count * 50_000, observedCost: cost
});
const sample = (window, end, points) => ({
  id: `${EMAIL}::gemini-${window}`, resetTimeMs: end, lastAt: points.at(-1).atMs, checkpoints: points
});

function report(t, samples, now, events = []) {
  const root = mkdtempSync(join(tmpdir(), 'quota-calibration-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const powertoolsDir = join(root, 'source'), ledgerDir = join(root, 'ledger');
  mkdirSync(powertoolsDir);
  mkdirSync(ledgerDir);
  writeFileSync(join(powertoolsDir, 'quota-samples.json'), JSON.stringify(samples));
  if (events.length) writeFileSync(join(powertoolsDir, 'usage-history-cache.json'), JSON.stringify(events));
  return buildQuotaReport({ powertoolsDir, ledgerDir, now }).accounts[0].pools[0];
}

function generateSamples({ contaminated, costPerStep = 2.4 }) {
  const samples = [];
  for (let week = 0; week < 4; week++) {
    const begin = START + week * WEEK;
    const weekly = [];
    let weeklyUsed = 0;
    let weeklyCount = 0;
    let weeklyCost = 0;
    for (let group = 0; group < 6; group++) {
      const start = begin + group * FIVE_HOURS;
      const short = [point(start, 1, 0, 0)];
      if (group === 0) weekly.push(point(start, 1, 0, 0));
      let shortUsed = 0;
      let shortCost = 0;
      for (let i = 1; i <= 6; i++) {
        const at = start + i * 2 * MINUTE;
        const step = group * 6 + i;
        const self = costPerStep / 2400;
        // 25 of 36 local steps have another rider and remain under a 4% total weekly drop.
        const other = contaminated && (step % 3 !== 0 || step === 36)
          ? 0.005 + (step * 7 % 31) / 1000 : 0;
        weeklyUsed += self + other;
        shortUsed += (self + other) * 4;
        weeklyCount++;
        weeklyCost += costPerStep;
        shortCost += costPerStep;
        weekly.push(point(at, 1 - weeklyUsed, weeklyCount, weeklyCost));
        short.push(point(at, 1 - shortUsed, i, shortCost));
      }
      samples.push(sample('5h', start + FIVE_HOURS, short));
    }
    samples.push(sample('weekly', begin + WEEK, weekly));
  }
  return samples;
}

function conserved(item) {
  const sum = item.remainingFraction + item.selfFraction + item.otherFraction +
    item.untrackedInitialFraction + item.unknownFraction;
  assert.ok(Math.abs(sum - 1) < 1e-10);
  assert.ok(Math.abs(item.idleOtherFraction + item.concurrentSplitOther - item.otherFraction) < 1e-10);
}

test('cross-window calibration separates 100+ sub-4% mixed-use samples', t => {
  const p = report(t, generateSamples({ contaminated: true }), START + 3 * WEEK + 26 * 60 * MINUTE);
  const item = p.weekly;
  assert.equal(item.attributionMode, 'cost-calibrated');
  assert.equal(item.hasConcurrentSplit, true);
  assert.ok(item.recentSegments.filter(segment => segment.concurrent).length > 1);
  assert.ok(item.calibratedPoolUsd.mid >= 2000 && item.calibratedPoolUsd.mid <= 2700,
    `Estimated weekly pool $${item.calibratedPoolUsd.mid}`);
  assert.ok(Math.abs(item.calibratedPoolUsd.windowRatio - 4) < 1e-10);
  assert.ok(Math.abs(item.selfFraction - 0.036) < 0.015, `Self fraction ${item.selfFraction}`);
  assert.equal(item.selfConfidenceRange.midFraction, item.selfFraction);
  assert.ok(item.selfConfidenceRange.lowFraction <= item.selfFraction &&
    item.selfConfidenceRange.highFraction >= item.selfFraction);
  assert.ok(Math.abs(p.fiveHour.calibratedPoolUsd.mid - item.calibratedPoolUsd.mid / 4) < 1e-8);
  conserved(item);
  conserved(p.fiveHour);
});

test('frequent small overlapping requests cannot erase the independently repeated clean plateau', t => {
  const p = report(t, generateSamples({ contaminated: true, costPerStep: 0.45 }), START + 3 * WEEK + 26 * 60 * MINUTE);
  assert.ok(Math.abs(p.weekly.calibratedPoolUsd.mid - 2400) < 1e-6);
  assert.ok(Math.abs(p.weekly.selfFraction - 36 * 0.45 / 2400) < 1e-6);
  conserved(p.weekly);
});

test('a solo account retains all valid debits as self usage', t => {
  const p = report(t, generateSamples({ contaminated: false }), START + 3 * WEEK + 26 * 60 * MINUTE);
  for (const item of [p.weekly, p.fiveHour]) {
    assert.equal(item.attributionMode, 'cost-calibrated');
    assert.equal(item.otherFraction, 0);
    assert.equal(item.hasConcurrentSplit, false);
    assert.ok(Math.abs(item.selfFraction - item.totalUsedFraction) < 1e-10);
    conserved(item);
  }
});

test('event-backed steps use the model and cache weights instead of identical checkpoint cost deltas', t => {
  const begin = START + 4 * WEEK;
  const first = begin + 2 * MINUTE, idle = begin + 4 * MINUTE, second = begin + 40 * MINUTE;
  const prior = Array.from({ length: 7 }, (_, i) => ({
    ...point(START + i * MINUTE, 1 - i * 3 / 2400, i, i * 3), observedTokens: i * 1_000_000
  }));
  const samples = [sample('weekly', START + WEEK, prior), sample('weekly', begin + WEEK, [
    point(begin, 1, 0, 0), { ...point(first, 0.8, 1, 20), observedTokens: 100_000_000 },
    { ...point(idle, 0.79, 1, 20), observedTokens: 100_000_000 },
    { ...point(second, 0.59, 2, 40), observedTokens: 200_000_000 }
  ])];
  const event = (id, model, timestampMs, inputTokens, cacheReadTokens) => ({
    id, model, timestampMs, accountEmail: EMAIL, inputTokens, cacheReadTokens,
    outputTokens: 1_000_000, thinkingTokens: 750_000, responseTokens: 250_000
  });
  const hydrogen = event('request-1', 'Gemini 4 Hydrogen', first, 9_000_000, 90_000_000);
  const neon = event('request-2', 'Gemini 4 Neon', second, 99_000_000, 0);
  const training = prior.slice(1).map((cp, i) => eventAt('prior-' + i, 'Gemini 4 Neon', cp.atMs));
  const { weekly } = report(t, samples, second, [...training, hydrogen, { ...hydrogen, conversationId: 'fork' }, neon]);
  assert.equal(weekly.calibratedPoolUsd.source, 'events');
  assert.equal(weekly.selfTokenDetail.requests, 2);
  assert.equal(weekly.selfTokenDetail.outputTokens, 2_000_000);
  assert.ok(Math.abs(weekly.selfTokenDetail.weightedCostUsd - 339.75) < 1e-10);
  const [newer, older] = weekly.recentSegments.filter(segment => segment.kind === 'self');
  assert.ok(Math.abs(newer.deltaFraction - 312 / 2400) < 1e-10);
  assert.ok(Math.abs(older.deltaFraction - 27.75 / 2400) < 1e-10);
  assert.equal(older.selfTokenDetail.requests, 1);
  conserved(weekly);
});

test('short delayed debits honor carried cost and long gaps or counter regressions discard it', () => {
  const step = (cost, requests, drop, elapsed = 1, counterUncertain = false, at = START) =>
    ({ cur: { atMs: at }, durationMs: elapsed * MINUTE, dCost: cost, dReqs: requests, dFrac: drop, counterUncertain });
  const rows = allocateDebits([
    step(2.4, 1, 0), step(0, 0, 0.001, 1, false, START + MINUTE),
    step(2.4, 1, 0, 1, false, START + 2 * MINUTE), step(0, 0, 0.01, 16, false, START + 18 * MINUTE),
    step(2.4, 1, 0, 1, false, START + 19 * MINUTE), step(0, 0, 0.02, 1, true, START + 20 * MINUTE),
    step(0, 0, 0.02, 1, false, START + 21 * MINUTE)
  ], 2400);
  assert.deepEqual(rows.map(x => x.self), [0.001, 0, 0, 0, 0, 0, 0]); // booked at request time
  assert.deepEqual(rows.map(x => x.idle), [0, 0, 0, 0.01, 0, 0, 0.02]);
  assert.equal(rows[5].unknown, 0.02);
  assert.ok(rows.every(x => x.concurrent === 0));
});

const near = (actual, expected, epsilon = 1e-9) =>
  assert.ok(Math.abs(actual - expected) <= epsilon, `expected ${expected}, got ${actual}`);
const RECENT = Date.UTC(2026, 11, 14);
const eventAt = (id, model, at, tokens = 1_000_000, extra = {}) => ({
  id, timestampMs: at, accountEmail: EMAIL, model, inputTokens: tokens, cacheReadTokens: 0, outputTokens: 0, ...extra
});

function recentFixture() {
  const events = [];
  const weekly = [], short = [];
  let requests = 0, tokens = 0, apiCost = 0, charged = 0;
  function add(model, cost, debit, extra = {}) {
    const at = RECENT + weekly.length * 3 * MINUTE;
    if (model) {
      events.push(eventAt('request-' + requests, model, at));
      requests++;
      tokens += 1_000_000;
      apiCost += cost;
    }
    charged += debit;
    const cp = { ...point(at, 1 - charged / 2400, requests, apiCost),
      observedTokens: tokens, unpricedRequests: 0, pricingMode: 'standard', ...extra };
    weekly.push(cp);
    short.push({ ...cp, fraction: 1 - charged / 600 });
  }
  add(null, 0, 0);
  for (let i = 0; i < 8; i++) add('Gemini 4 Neon', 3, 3);
  return { events, weekly, short, add, read: t => report(t, [
    sample('weekly', RECENT + WEEK, weekly), sample('5h', RECENT + FIVE_HOURS, short)
  ], weekly.at(-1).atMs + 2 * MINUTE, events) };
}

test('event-calibrated Neon, Carbon and Hydrogen split concurrent and idle usage in both windows', t => {
  const f = recentFixture();
  f.add('Gemini 4 Carbon High', 4, 12);
  f.add('Gemini 4 Hydrogen', 1.5, 1.5 + 4);
  f.add(null, 0, 3);
  const result = f.read(t);
  for (const [item, cap] of [[result.weekly, 2400], [result.fiveHour, 600]]) {
    assert.equal(item.attributionMode, 'cost-calibrated');
    assert.equal(item.calibratedPoolUsd.source, 'events');
    assert.equal(item.calibratedPoolUsd.stable, true);
    near(item.calibratedPoolUsd.mid, cap);
    near(item.selfFraction, 37.5 / cap);
    near(item.concurrentSplitOther, 4 / cap);
    near(item.idleOtherFraction, 3 / cap);
    near(item.selfTokenDetail.weightedCostUsd, 29.5);
    near(item.trackedSelfCostUsd, 29.5);
    near(item.unknownFraction, 0);
    conserved(item);
  }
});

test('a late idle debit spends only the unpaid local budget and preserves the original request time', t => {
  const f = recentFixture();
  f.add('Gemini 4 Carbon', 4, 0);
  const at = f.weekly.at(-1).atMs;
  f.add(null, 0, 18);
  f.add(null, 0, 6);
  const { weekly } = f.read(t);
  near(weekly.selfFraction, 36 / 2400);
  near(weekly.idleOtherFraction, 12 / 2400);
  near(weekly.concurrentSplitOther, 0);
  const local = weekly.recentSegments.find(s => s.kind === 'self');
  assert.equal(local.endMs, at);
  assert.equal(local.requests, 9);
  conserved(weekly);
});

test('a reservation followed by a refund cannot rescale an unrelated idle debit', t => {
  const f = recentFixture();
  f.add(null, 0, 24);
  f.add('Gemini 4 Neon', 3, 18);
  f.add(null, 0, -15);
  const { weekly } = f.read(t);
  near(weekly.selfFraction, 27 / 2400);
  near(weekly.idleOtherFraction, 24 / 2400);
  near(weekly.concurrentSplitOther, 0);
  conserved(weekly);
});

test('a delayed refund cancels the reservation before a later settled request', t => {
  const f = recentFixture();
  f.add('Gemini 4 Neon', 3, 15);
  f.add('Gemini 4 Neon', 3, 3);
  f.add(null, 0, -12);
  const { weekly, fiveHour } = f.read(t);
  for (const [item, cap] of [[weekly, 2400], [fiveHour, 600]]) {
    near(item.selfFraction, 30 / cap);
    near(item.otherFraction, 0);
    conserved(item);
  }
});

test('only completions near the end of a compacted interval can pay later debits, once', t => {
  for (const late of [false, true]) {
    const f = recentFixture();
    f.add('Gemini 4 Carbon', 4, 0);
    f.add('Gemini 4 Neon', 3, 0);
    f.weekly.splice(-2, 1);
    f.weekly.at(-1).atMs += 60 * MINUTE;
    if (late) f.events.at(-1).timestampMs += 60 * MINUTE;
    for (let i = 0; i < 2; i++) {
      const last = f.weekly.at(-1);
      f.weekly.push({ ...last, atMs: last.atMs + 3 * MINUTE, fraction: last.fraction - 4 / 2400 });
    }
    const result = report(t, [sample('weekly', RECENT + WEEK, f.weekly)],
      f.weekly.at(-1).atMs + 3 * MINUTE, f.events).weekly;
    near(result.selfFraction, (late ? 27 : 24) / 2400);
    near(result.idleOtherFraction, (late ? 5 : 8) / 2400);
    near(result.concurrentSplitOther, 0);
    conserved(result);
  }
});

test('a late first checkpoint can settle a verified recent request, without spending the opening balance', t => {
  const f = recentFixture();
  f.short.splice(0, 8);
  f.short[0].fraction = 1 - 21 / 600;
  f.add('Gemini 4 Neon', 3, 3);
  const { fiveHour } = f.read(t);
  near(fiveHour.selfFraction, 27 / 600);
  near(fiveHour.otherFraction, 0);
  conserved(fiveHour);
  f.short[0].fraction = 1 - 33 / 600;
  f.short[1].fraction = 1 - 33 / 600;
  const next = f.read(t).fiveHour;
  near(next.selfFraction, 24 / 600);
  near(next.untrackedInitialFraction, 9 / 600);
  near(next.otherFraction, 0);
  assert.match(formatSummaryText({ accounts: [{ email: EMAIL, pools: [{ fiveHour: next }] }] }),
    /本人消耗 4.0% \/ 并发他人 — \/ 空窗他人 —/);
  conserved(next);
});

test('model-aware matching restores a split debit without borrowing across an idle boundary', t => {
  const f = recentFixture();
  f.add('Gemini 4 Carbon', 4, 3);
  f.add('Gemini 4 Neon', 3, 12);
  f.add(null, 0, 6);
  f.add('Gemini 4 Hydrogen', 1.5, 7.5);
  const { weekly } = f.read(t);
  near(weekly.selfFraction, 40.5 / 2400);
  near(weekly.idleOtherFraction, 6 / 2400);
  near(weekly.concurrentSplitOther, 6 / 2400);
  near(weekly.recentSegments[0].deltaFraction, 1.5 / 2400);
  conserved(weekly);
});

test('incomplete, excessive and unpriced events do not manufacture simultaneous usage', t => {
  for (const mode of ['missing-costliest', 'excess', 'token-gap', 'unpriced', 'remote', 'mode-change']) {
    const f = recentFixture();
    const at = f.weekly.at(-1).atMs + 3 * MINUTE;
    const cp = { ...point(at, 1 - 96 / 2400, 15, 92), observedTokens: 7_000_000 + 8_000_000,
      unpricedRequests: mode === 'unpriced' ? 1 : 0, pricingMode: mode === 'mode-change' ? 'promo' : 'standard' };
    f.weekly.push(cp);
    if (mode === 'remote') {
      f.events.push(eventAt('foreign', 'Gemini 4 Neon', at, 1_000_000, { isRemotePeer: true }));
    } else {
      const count = mode === 'missing-costliest' ? 6 : mode === 'excess' ? 8 : 7;
      for (let i = 0; i < count; i++) f.events.push(eventAt('more-' + i, 'Gemini 4 Neon', at));
    }
    if (mode === 'token-gap') cp.observedTokens++;
    const { weekly } = f.read(t);
    near(weekly.selfFraction, 24 / 2400);
    near(weekly.unknownFraction, 72 / 2400);
    near(weekly.otherFraction, 0);
    conserved(weekly);
  }
});

test('an unmatched recent zero counter waits for backfill, then becomes idle only after the grace period', t => {
  const f = recentFixture();
  f.add(null, 0, 240);
  const at = f.weekly.at(-1).atMs;
  const pending = report(t, [sample('weekly', RECENT + WEEK, f.weekly)], at + MINUTE, f.events).weekly;
  near(pending.unknownFraction, .1);
  near(pending.otherFraction, 0);
  assert.equal(pending.hasSurgeAlert, false);
  const settled = f.read(t).weekly;
  near(settled.idleOtherFraction, .1);
  assert.equal(settled.hasSurgeAlert, true);
  const correction = eventAt('late', 'Gemini 4 Carbon', at, 20_000_000);
  f.events.push(correction);
  Object.assign(f.weekly.at(-1), { observedTokens: 28_000_000, observedRequests: 9, observedCost: 104 });
  const recovered = f.read(t).weekly;
  near(recovered.selfFraction, 264 / 2400);
  near(recovered.otherFraction, 0);
  assert.equal(recovered.hasSurgeAlert, false);
});

test('four observations cannot become five by duplicating windows or aggregating bursts', () => {
  const steps = Array.from({ length: 4 }, (_, i) => ({
    key: String(i), prev: { atMs: RECENT + i * MINUTE }, cur: { atMs: RECENT + (i + 1) * MINUTE },
    dReqs: 1, durationMs: MINUTE, dCost: 0.25, dFrac: 0.25 / 2400
  }));
  assert.equal(calibratePoolCapacity([{ window: 'weekly', steps },
    { window: '5h', steps: steps.map(s => ({ ...s, dFrac: s.dFrac * 4 })) }]), null);
});

test('a stable new capacity replaces older readings and account plans stay isolated', () => {
  const steps = Array.from({ length: 240 }, (_, i) => ({
    key: String(i), prev: { atMs: RECENT + i * MINUTE }, cur: { atMs: RECENT + (i + 1) * MINUTE },
    dReqs: 1, durationMs: MINUTE, dCost: 3, dFrac: 3 / (i < 144 ? 600 : 2400), source: 'events'
  }));
  near(calibratePoolCapacity([{ window: 'weekly', steps }], 'ultra').mid, 2400);
  near(calibratePoolCapacity([{ window: 'weekly', steps: steps.slice(0, 144) }], 'ultra').mid, 600);
  assert.equal(calibratePoolCapacity([{ window: 'weekly', steps: steps.slice(0, 1) }], 'ultra'), null);
});

test('a later isolated request cannot absorb an earlier concurrent debit across a four-hour break', t => {
  const f = recentFixture();
  f.add('Gemini 4 Neon', 3, 243);
  f.add('Gemini 4 Carbon', 4, 1);
  f.weekly.at(-1).atMs += 4 * 60 * MINUTE;
  f.events.at(-1).timestampMs = f.weekly.at(-1).atMs;
  const at = f.weekly.at(-1).atMs;
  const result = report(t, [sample('weekly', RECENT + WEEK, f.weekly)], at + MINUTE, f.events).weekly;
  near(result.concurrentSplitOther, .1);
  near(result.selfFraction, 28 / 2400);
  conserved(result);
});

test('a compacted 5h reservation settles only if the full event total agrees without idle readings', t => {
  for (const mode of ['matched', 'idle', 'extra']) {
    const f = recentFixture();
    f.add('Gemini 4 Neon', 3, mode === 'extra' ? 33 : 12);
    if (mode === 'idle') f.add(null, 0, 2);
    f.add('Gemini 4 Carbon', 4, mode === 'idle' ? 1 : 3);
    for (const pts of [f.weekly, f.short]) pts.at(-1).atMs += 60 * MINUTE;
    f.events.at(-1).timestampMs = f.weekly.at(-1).atMs;
    const { fiveHour, weekly } = f.read(t);
    for (const [item, cap] of [[fiveHour, 600], [weekly, 2400]]) {
      near(item.selfFraction, (mode === 'matched' ? 39 : mode === 'extra' ? 30 : 28) / cap);
      near(item.idleOtherFraction, (mode === 'idle' ? 2 : 0) / cap);
      near(item.concurrentSplitOther, (mode === 'matched' ? 0 : mode === 'extra' ? 30 : 9) / cap);
      conserved(item);
    }
  }
});

test('lost Carbon event coverage must not convert the missing price multiplier to concurrent usage', t => {
  const f = recentFixture();
  f.add('Gemini 4 Carbon', 4, 12);
  f.events.pop();
  const { weekly } = f.read(t);
  near(weekly.selfFraction, 24 / 2400);
  near(weekly.otherFraction, 0);
  near(weekly.unknownFraction, 12 / 2400);
  conserved(weekly);
});

test('an interior 5h idle reading refines a weekly aggregate without charging it twice', t => {
  const f = recentFixture();
  f.add('Gemini 4 Neon', 3, 3);
  f.add(null, 0, 6);
  f.add('Gemini 4 Neon', 3, 6);
  f.weekly.splice(-3, 2);
  const { weekly, fiveHour } = f.read(t);
  for (const [item, cap] of [[weekly, 2400], [fiveHour, 600]]) {
    near(item.selfFraction, 30 / cap);
    near(item.concurrentSplitOther, 3 / cap);
    near(item.idleOtherFraction, 6 / cap);
    conserved(item);
  }
});

test('only corroborated 5h usage can settle a cost across a long weekly gap', t => {
  const f = recentFixture();
  f.add('Gemini 4 Neon', 3, 12);
  f.short.at(-1).fraction = 1 - 27 / 600;
  f.add('Gemini 4 Carbon', 4, 3);
  f.weekly.at(-1).atMs += 40 * MINUTE;
  f.short.at(-1).atMs = f.weekly.at(-1).atMs;
  f.events.at(-1).timestampMs = f.weekly.at(-1).atMs;
  const { weekly } = f.read(t);
  near(weekly.selfFraction, 39 / 2400);
  near(weekly.otherFraction, 0);
  conserved(weekly);
});

test('a next-day 5h reading cannot absorb yesterday’s concurrent debit', t => {
  const f = recentFixture();
  f.add('Gemini 4 Neon', 3, 243);
  f.add('Gemini 4 Carbon', 4, 1);
  const day = 24 * 60 * MINUTE;
  const cp = f.weekly.at(-1);
  cp.atMs += day;
  f.events.at(-1).timestampMs = cp.atMs;
  const today = [
    { ...point(cp.atMs - MINUTE, 1, 0, 0), pricingMode: 'standard' },
    { ...point(cp.atMs, 1 - 12 / 600, 1, 4), observedTokens: 1_000_000, pricingMode: 'standard' }
  ];
  const { weekly } = report(t, [sample('weekly', RECENT + WEEK, f.weekly),
    sample('5h', cp.atMs - MINUTE + FIVE_HOURS, today)], cp.atMs + 2 * MINUTE, f.events);
  near(weekly.selfFraction, 28 / 2400);
  near(weekly.concurrentSplitOther, 0.1);
  conserved(weekly);
});

test('the completion time controls idle carry on both sides of the 15-minute cutoff', t => {
  for (const jitter of [-1, 0, 1]) {
    const f = recentFixture();
    const start = f.weekly.at(-1).atMs;
    f.add('Gemini 4 Carbon', 4, 0);
    f.events.at(-1).timestampMs = start + MINUTE;
    f.weekly.at(-1).atMs = start + 15 * MINUTE + jitter;
    f.add(null, 0, 240);
    f.weekly.at(-1).atMs = start + 24 * MINUTE;
    const a = report(t, [sample('weekly', RECENT + WEEK, f.weekly)],
      start + 26 * MINUTE, f.events).weekly;
    near(a.selfFraction, 24 / 2400);
    near(a.idleOtherFraction, .1);
    assert.equal(a.hasSurgeAlert, true);
    conserved(a);
  }
});

test('a missing last Carbon event cannot borrow a weighted baseline for raw counter costs', t => {
  const pts = [point(RECENT, 1, 0, 0)];
  const events = [];
  for (const n of [1, 2, 3, 4]) {
    const at = RECENT + n * 3 * MINUTE;
    const tokens = n === 4 ? 18_000_000 : n * 2_000_000;
    pts.push({ ...point(at, 1 - tokens / 200_000_000, n, tokens * 4e-6),
      observedTokens: tokens, pricingMode: 'standard' });
    events.push(eventAt('carbon-' + n, 'Gemini 4 Carbon', at, n === 4 ? 12_000_000 : 2_000_000));
  }
  for (const count of [0, 3, 4]) {
    const a = report(t, [sample('weekly', RECENT + WEEK, pts)],
      RECENT + 20 * MINUTE, events.slice(0, count)).weekly;
    assert.equal(a.attributionMode, 'raw-fallback');
    near(a.selfFraction, .09);
    near(a.concurrentSplitOther, 0);
    conserved(a);
  }
});
