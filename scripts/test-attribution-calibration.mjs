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

test('a default 5h conversion alone cannot justify moving a weekly charge across a long gap', t => {
  const f = recentFixture();
  // The weekly price is stable but only one normal checkpoint overlaps.
  f.short.splice(0, 7);
  f.add('Gemini 4 Neon', 3, 12);
  f.short.at(-1).fraction = 1 - 27 / 600;
  f.add('Gemini 4 Carbon', 4, 3);
  f.weekly.at(-1).atMs += 40 * MINUTE;
  f.short.at(-1).atMs = f.weekly.at(-1).atMs;
  f.events.at(-1).timestampMs = f.weekly.at(-1).atMs;
  const { weekly } = f.read(t);
  assert.equal(weekly.calibratedPoolUsd.stable, true);
  near(weekly.selfFraction, 30 / 2400);
  near(weekly.concurrentSplitOther, 9 / 2400);
  conserved(weekly);
});

test('a zero weekly debit can settle against a matching pair of final 5h readings', t => {
  for (const delayed of [false, true]) {
    const f = recentFixture();
    f.add('Gemini 4 Neon', 3, delayed ? 0 : 15);
    f.short.at(-1).fraction = 1 - 27 / 600;
    f.add('Gemini 4 Carbon', 4, delayed ? 15 : 0);
    f.weekly.at(-1).atMs += 40 * MINUTE;
    f.short.at(-1).atMs = f.weekly.at(-1).atMs;
    f.events.at(-1).timestampMs = f.weekly.at(-1).atMs;
    const { weekly } = f.read(t);
    near(weekly.selfFraction, 39 / 2400);
    near(weekly.otherFraction, 0);
    near(weekly.unknownFraction, 0);
    conserved(weekly);
  }
});

test('5h concurrent charges are protected during nearby, continuous and long-range matching', t => {
  for (const minutes of [3, 12, 43]) {
    const f = recentFixture();
    f.add('Gemini 4 Neon', 3, 12);
    f.add('Gemini 4 Carbon', 4, 3);
    f.short.at(-1).fraction = 1 - 48 / 600;
    f.weekly.at(-1).atMs += (minutes - 3) * MINUTE;
    f.short.at(-1).atMs = f.weekly.at(-1).atMs;
    f.events.at(-1).timestampMs = f.weekly.at(-1).atMs;
    const { weekly } = f.read(t);
    near(weekly.selfFraction, 30 / 2400);
    near(weekly.concurrentSplitOther, 9 / 2400);
    near(weekly.idleOtherFraction, 0);
    conserved(weekly);
  }
});

test('weekly compaction preserves verified idle and concurrent usage, even during idle grace', t => {
  for (const [other, skew] of [[0, 0], [9, 0], [0, 1], [9, 1]]) {
    const f = recentFixture();
    f.add('Gemini 4 Neon', 3, 3 + other);
    f.add(null, 0, 6);
    f.add('Gemini 4 Carbon', 4, 3);
    f.weekly.splice(-3, 2);
    f.short.at(-1).atMs += skew;
    for (const elapsed of [89_999, 90_000]) {
      const { weekly } = report(t, [sample('weekly', RECENT + WEEK, f.weekly),
        sample('5h', RECENT + FIVE_HOURS, f.short)], f.weekly.at(-1).atMs + elapsed, f.events);
      near(weekly.idleOtherFraction, 6 / 2400);
      near(weekly.selfFraction, 30 / 2400);
      near(weekly.concurrentSplitOther, other / 2400);
      conserved(weekly);
    }
  }
});

test('a compacted weekly reading can settle later without relabeling its idle use as concurrent', t => {
  for (const [later, idle, concurrent] of [[3, 4, 0], [4, 5, 0], [6, 6, 1], [8, 6, 3]]) {
    const f = recentFixture();
    f.add('Gemini 4 Neon', 3, 4);
    f.add(null, 0, 6);
    f.add('Gemini 4 Carbon', 4, 9);
    f.short.at(-1).fraction = 1 - 46 / 600;
    f.add('Gemini 4 Neon', 3, later);
    f.short.at(-1).fraction = 1 - 49 / 600;
    for (const series of [f.weekly, f.short]) series.at(-1).atMs += 40 * MINUTE;
    f.events.at(-1).timestampMs = f.weekly.at(-1).atMs;
    f.weekly.splice(-4, 2);
    const { weekly } = f.read(t);
    near(weekly.selfFraction, 42 / 2400);
    near(weekly.idleOtherFraction, idle / 2400);
    near(weekly.concurrentSplitOther, concurrent / 2400);
    conserved(weekly);
  }
});

test('unpaid confirmed requests take priority over refining the split between other users', t => {
  const f = recentFixture();
  f.add('Gemini 4 Neon', 3, 4);
  f.add(null, 0, 6);
  f.add('Gemini 4 Carbon', 4, 9);
  f.short.at(-1).fraction = 1 - 46 / 600;
  f.add('Gemini 4 Neon', 3, 6);
  f.short.at(-1).fraction = 1 - 49 / 600;
  f.add('Gemini 4 Neon', 3, 0);
  f.short.at(-1).fraction = 1 - 52 / 600;
  for (const points of [f.weekly, f.short]) {
    points.at(-2).atMs += 40 * MINUTE;
    points.at(-1).atMs += 80 * MINUTE;
  }
  for (const n of [-1, -2]) f.events.at(n).timestampMs = f.weekly.at(n).atMs;
  f.weekly.splice(-5, 2);
  const { weekly } = f.read(t);
  near(weekly.selfFraction, 45 / 2400);
  near(weekly.idleOtherFraction, 4 / 2400);
  near(weekly.concurrentSplitOther, 0);
  conserved(weekly);
});

test('a compacted checkpoint uses only 5h-confirmed completions in range, once', t => {
  for (const mode of ['verified', 'too late', 'unconfirmed', 'missing donor']) {
    const f = recentFixture();
    f.add('Gemini 4 Neon', 3, 12);
    f.short.at(-1).fraction = 1 - 27 / 600;
    const donor = f.weekly.at(-1);
    if (mode === 'missing donor') f.short.pop();
    const early = donor.atMs + FIVE_HOURS + (mode === 'too late' ? 1 : -1);
    const end = donor.atMs + FIVE_HOURS + 20 * MINUTE;
    f.events.push(eventAt('early', 'Gemini 4 Neon', early), eventAt('late', 'Gemini 4 Carbon', end));
    f.weekly.push({ ...donor, atMs: end, fraction: donor.fraction - 1 / 2400,
      observedRequests: 11, observedTokens: 11_000_000, observedCost: 34 });
    const start = early - MINUTE;
    const next = [
      point(start, 1, 0, 0),
      { ...point(early, 1 - 3 / 600, 1, 3), observedTokens: 1_000_000 },
      { ...point(end, 1 - 15 / 600, 2, 7), observedTokens: 2_000_000 }
    ];
    if (mode === 'unconfirmed') next[1].observedTokens = 0;
    const { weekly } = report(t, [sample('weekly', RECENT + WEEK, f.weekly),
      sample('5h', RECENT + FIVE_HOURS, f.short), sample('5h', start + FIVE_HOURS, next)],
      end + 2 * MINUTE, f.events);
    const moved = mode === 'verified' ? 3 : 0;
    near(weekly.selfFraction, (28 + moved) / 2400);
    near(weekly.concurrentSplitOther, (9 - moved) / 2400);
    near(weekly.idleOtherFraction, 0);
    assert.equal(weekly.trackedSelfRequests, 11);
    near(weekly.recentSegments[0].deltaFraction, (1 + moved) / 2400);
    conserved(weekly);
  }
});

test('disjoint confirmed requests at opposite ends of a long checkpoint have separate budgets', t => {
  const f = recentFixture();
  f.add('Gemini 4 Neon', 3, 6);
  f.short.at(-1).fraction = 1 - 27 / 600;
  const early = f.weekly.at(-1).atMs + 20 * MINUTE;
  const late = early + 11 * 60 * MINUTE;
  f.events.push(eventAt('early', 'Gemini 4 Neon', early), eventAt('late', 'Gemini 4 Neon', late),
    eventAt('following', 'Gemini 4 Neon', late + 20 * MINUTE));
  const checkpoint = (at, funds, count) => ({
    ...point(at, 1 - funds / 2400, count, count * 3), observedTokens: count * 1_000_000
  });
  f.weekly.push(checkpoint(late, 30, 11), checkpoint(late + 20 * MINUTE, 36, 12));
  f.short.push(checkpoint(early, 30 * 4, 10));
  const other = [checkpoint(late - MINUTE, 0, 0), checkpoint(late, 3 * 4, 1),
    checkpoint(late + 20 * MINUTE, 6 * 4, 2)];
  const { weekly } = report(t, [sample('weekly', RECENT + WEEK, f.weekly),
    sample('5h', RECENT + FIVE_HOURS, f.short), sample('5h', late - MINUTE + FIVE_HOURS, other)],
    late + 22 * MINUTE, f.events);
  near(weekly.selfFraction, 36 / 2400);
  near(weekly.concurrentSplitOther, 0);
  assert.equal(weekly.trackedSelfRequests, 12);
  conserved(weekly);
});

test('a 5h receipt spanning two weekly steps proves only the cost inside each step', t => {
  for (const paid of [3, 12, 15]) {
    const f = recentFixture();
    f.add('Gemini 4 Neon', 3, 15);
    f.short.at(-1).fraction = 1 - 27 / 600;
    f.add('Gemini 4 Neon', 3, 3);
    f.add('Gemini 4 Carbon', 4, 0);
    f.short.splice(-2, 1);
    f.short.at(-1).fraction = 1 - (27 + paid) / 600;
    f.weekly.at(-1).atMs += 45 * MINUTE;
    f.short.at(-1).atMs = f.weekly.at(-1).atMs;
    f.events.at(-1).timestampMs = f.weekly.at(-1).atMs;
    const { weekly } = f.read(t);
    // The first request can account for up to three units of the receipt.
    near(weekly.selfFraction, (30 + paid - 3) / 2400);
    near(weekly.concurrentSplitOther, (15 - paid) / 2400);
    conserved(weekly);
  }
});

test('a donor overlapping a longer 5h receipt must leave the entire overlapping charge covered', t => {
  for (const [weeklyDebit, delay] of [[8, 3], [8, 10], [8, 12], [8, 53], [12, 10], [12, 53], [24, 53]]) {
    const f = recentFixture();
    f.add('Gemini 4 Neon', 3, 3);
    f.add('Gemini 4 Neon', 3, weeklyDebit);
    f.short.splice(-2, 1);
    f.short.at(-1).fraction = 1 - 33 / 600; // one joint reading for both Neon requests plus 3 concurrent
    f.add('Gemini 4 Carbon', 4, 0);
    f.short.at(-1).fraction = 1 - 45 / 600;
    f.weekly.at(-1).atMs += (delay - 3) * MINUTE;
    f.short.at(-1).atMs = f.weekly.at(-1).atMs;
    f.events.at(-1).timestampMs = f.weekly.at(-1).atMs;
    const { weekly } = f.read(t);
    const moved = Math.min(12, Math.max(0, weeklyDebit - 9));
    near(weekly.selfFraction, (30 + moved) / 2400);
    near(weekly.concurrentSplitOther, (weeklyDebit - 3 - moved) / 2400);
    conserved(weekly);
  }
});

test('idle grace keeps corroborated idle charges pending without lending them to a local request', t => {
  const f = recentFixture();
  f.add('Gemini 4 Neon', 3, 0);
  f.short.at(-1).fraction = 1 - 27 / 600;
  f.add(null, 0, 9);
  f.short.at(-1).fraction = 1 - 36 / 600;
  f.add('Gemini 4 Neon', 3, 3);
  f.short.at(-1).fraction = 1 - 39 / 600;
  f.weekly.pop();
  for (const elapsed of [89_999, 90_000]) {
    const { weekly } = report(t, [sample('weekly', RECENT + WEEK, f.weekly),
      sample('5h', RECENT + FIVE_HOURS, f.short)], f.weekly.at(-1).atMs + elapsed, f.events);
    near(weekly.selfFraction, 24 / 2400);
    near(weekly.unknownFraction, elapsed < 90_000 ? 9 / 2400 : 0);
    near(weekly.idleOtherFraction, elapsed < 90_000 ? 0 : 9 / 2400);
    conserved(weekly);
  }
});

test('a late weekly charge can use only a proven surplus at the first idle checkpoint', t => {
  for (const [delay, idle, moved] of [[3, 9, 0], [21, 6, 3], [21, 8, 1], [31, 6, 0]]) {
    const f = recentFixture();
    f.add('Gemini 4 Neon', 3, 0);
    f.short.at(-1).fraction = 1 - 27 / 600;
    const requestTime = f.weekly.at(-1).atMs;
    f.add(null, 0, 9);
    f.short.at(-1).fraction = 1 - (27 + idle) / 600;
    f.add('Gemini 4 Neon', 3, 3);
    f.short.at(-1).fraction = 1 - (30 + idle) / 600;
    for (const points of [f.weekly, f.short]) {
      points.at(-2).atMs = requestTime + delay * MINUTE;
      points.at(-1).atMs = requestTime + (delay + 3) * MINUTE;
    }
    f.events.at(-1).timestampMs = f.weekly.at(-1).atMs;
    const { weekly } = f.read(t);
    near(weekly.selfFraction, (27 + moved) / 2400);
    near(weekly.idleOtherFraction, (9 - moved) / 2400);
    near(weekly.concurrentSplitOther, 0);
    conserved(weekly);
  }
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
