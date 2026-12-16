import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { buildQuotaReport } from '../src/engine.mjs';

// Public API only: every source and ledger path belongs to a disposable fixture.
// Run: node --test scripts/test-bar-math.mjs
const NOW = Date.UTC(2026, 10, 30, 12);
const MINUTE = 60_000;
const EPS = 1e-10;
const COUNTERS = ['observedRequests', 'observedTokens', 'observedCost'];
const PARTS = ['selfFraction', 'otherFraction', 'untrackedInitialFraction', 'unknownFraction'];

function near(actual, expected, label) {
  assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) <= EPS,
    `${label}: expected ${expected}, got ${actual}`);
}

function point(fraction, requests = 0, tokens = 0, cost = 0) {
  return { fraction, observedRequests: requests, observedTokens: tokens, observedCost: cost };
}

function fixture(t, window) {
  const temp = resolve(tmpdir());
  const root = mkdtempSync(join(temp, 'quota-bar-math-'));
  // Validate the absolute deletion target before registering recursive cleanup.
  assert.equal(dirname(resolve(root)), temp);
  assert.ok(basename(root).startsWith('quota-bar-math-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const powertoolsDir = join(root, 'powertools');
  const ledgerDir = join(root, 'ledger');
  mkdirSync(powertoolsDir);
  mkdirSync(ledgerDir);
  writeFileSync(join(powertoolsDir, 'account-timeline.json'), '[]');
  // Empty synthetic account list also isolates any future snapshot fallback.
  writeFileSync(join(powertoolsDir, 'accounts.json'), '{"accounts":[]}');
  const duration = window === 'weekly' ? 7 * 24 * 60 * MINUTE : 5 * 60 * MINUTE;
  return (points, { early = false, spacing = MINUTE } = {}) => {
    const start = NOW - (points.length + 1) * spacing;
    const resetTimeMs = early ? start - 5 * MINUTE + duration : NOW + duration / 2;
    writeFileSync(join(powertoolsDir, 'quota-samples.json'), JSON.stringify([{
      id: `fixture@example.test::3p-${window}`,
      resetTimeMs,
      lastAt: start + (points.length - 1) * spacing,
      checkpoints: points.map((p, i) => ({ atMs: start + i * spacing, ...p }))
    }]));
    const report = buildQuotaReport({ powertoolsDir, ledgerDir, now: NOW });
    const pool = report.accounts.find(a => a.email === 'fixture@example.test')?.pools
      .find(p => p.pool === 'claude');
    const cycle = pool?.[window === 'weekly' ? 'weekly' : 'fiveHour'];
    assert.ok(cycle, 'fixture must produce a Claude / GPT cycle');
    return cycle;
  };
}

function conserved(c) {
  for (const key of [...PARTS, 'remainingFraction', 'totalUsedFraction', 'concurrentSplitOther']) {
    assert.ok(Number.isFinite(c[key]) && c[key] >= 0 && c[key] <= 1,
      `${key} must be finite and within [0, 1], got ${c[key]}`);
  }
  near(PARTS.reduce((sum, key) => sum + c[key], 0), c.totalUsedFraction, 'bar parts sum = used');
  near(c.remainingFraction + c.totalUsedFraction, 1, 'remaining + used = 1');
  assert.ok(c.concurrentSplitOther <= c.otherFraction + EPS, 'concurrent other is part of other');
  for (const key of ['estimatedSelfFraction', 'estimatedOtherFraction']) {
    if (c[key] != null) {
      assert.ok(Number.isFinite(c[key]) && c[key] >= 0 && c[key] <= c.totalUsedFraction + EPS,
        `${key} must stay within the used budget`);
    }
  }
  if (c.estimatedSelfFraction != null && c.estimatedOtherFraction != null) {
    near(c.estimatedSelfFraction + c.estimatedOtherFraction, c.totalUsedFraction, 'estimated split');
  }
  const byKind = { self: 0, other: 0, unknown: 0 };
  for (const segment of c.recentSegments) {
    assert.ok(Object.hasOwn(byKind, segment.kind), `unexpected kind: ${segment.kind}`);
    assert.ok(Number.isFinite(segment.deltaFraction) && segment.deltaFraction >= 0,
      'segment delta must be finite and nonnegative');
    const concurrent = segment.otherSplitFraction ?? 0;
    assert.ok(Number.isFinite(concurrent) && concurrent >= 0, 'concurrent segment must be nonnegative');
    byKind[segment.kind] += segment.deltaFraction;
    byKind.other += concurrent;
  }
  // recentSegments is capped at eight; initial other/unknown may have no segment.
  assert.ok(byKind.self <= c.selfFraction + EPS, 'recent self must fit self budget');
  assert.ok(byKind.other <= c.otherFraction + EPS, 'recent other must fit other budget');
  assert.ok(byKind.unknown <= c.unknownFraction + c.untrackedInitialFraction + EPS,
    'recent unknown must fit unknown budget');
}

for (const window of ['weekly', '5h']) {
  test(`${window}: large raw initial drop stays untracked after rebound below the self threshold`, t => {
    // Original drop is 80%, even though the surviving budget is only 5%.
    // Budget clipping must not turn uncertain opening usage into measured self.
    const c = fixture(t, window)([point(.2, 1, 100, 1), point(.95, 2, 200, 2)], { early: true });
    near(c.totalUsedFraction, .05, 'remaining initial budget');
    near(c.selfFraction, 0, 'large raw initial drop cannot qualify as early self');
    near(c.otherFraction, 0, 'initial other is not proven');
    near(c.untrackedInitialFraction, .05, 'clipped opening usage stays untracked');
    assert.equal(c.estimatedSelfFraction, null);
    assert.equal(c.hasSurgeAlert, false);
    assert.ok(c.recentSegments.every(s => s.kind !== 'self' || s.deltaFraction === 0),
      'no positive opening self segment may be fabricated');
    conserved(c);
  });

  const cases = [
    { name: 'initial idle', points: [point(.2), point(.1), point(.9)], field: 'otherFraction', used: .1 },
    { name: 'initial early self', points: [point(.95, 1, 100, 1), point(.99, 2, 200, 2)], early: true, field: 'selfFraction', used: .01 },
    { name: 'initial untracked', points: [point(.2, 1, 100, 1), point(.1, 2, 200, 2), point(.9, 3, 300, 3)], field: 'untrackedInitialFraction', used: .1 }
  ];
  for (const entry of cases) {
    for (const fullRecovery of [false, true]) {
      test(`${window}: ${entry.name} rebound${fullRecovery ? ' to 100%' : ' above first sample'}`, t => {
        const points = entry.points.map(p => ({ ...p }));
        if (fullRecovery) points.at(-1).fraction = 1;
        const c = fixture(t, window)(points, { early: entry.early });
        conserved(c);
        near(c.totalUsedFraction, fullRecovery ? 0 : entry.used, 'net used after recovery');
        near(c[entry.field], fullRecovery ? 0 : entry.used, 'initial branch bounded by net used');
        assert.equal(c.hasSurgeAlert, false, 'refunded drops must not leave a surge warning');
      });
    }
  }

  for (const value of [undefined, null]) {
    const label = value === null ? 'null' : 'missing';
    test(`${window}: all ${label} counters become unknown without surge`, t => {
      const points = [point(1), point(.8), point(.6)].map(p => {
        for (const field of COUNTERS) p[field] = value;
        return p;
      });
      const c = fixture(t, window)(points);
      near(c.unknownFraction, .4, 'unknown consumption');
      near(c.selfFraction, 0, 'no confirmed self');
      near(c.otherFraction, 0, 'no confirmed other');
      assert.equal(c.hasSurgeAlert, false);
      assert.equal(c.estimatedSelfFraction, null);
      assert.equal(c.estimatedOtherFraction, null);
      conserved(c);
      for (const segment of c.recentSegments) {
        assert.equal(segment.kind, 'unknown');
        assert.equal(segment.surge, false);
        for (const field of ['requests', 'tokens', 'costUsd']) {
          assert.equal(segment[field], null, `merged unknown ${field} must remain null`);
        }
      }
    });

    for (const field of COUNTERS) {
      for (const endpoint of [0, 1]) {
        test(`${window}: ${label} ${field} at endpoint ${endpoint} invalidates attribution`, t => {
          const points = [point(1), point(.7)];
          points[endpoint][field] = value;
          const c = fixture(t, window)(points);
          near(c.unknownFraction, .3, 'incomplete counter interval is unknown');
          near(c.selfFraction, 0, 'no confirmed self');
          near(c.otherFraction, 0, 'no confirmed other');
          assert.equal(c.hasSurgeAlert, false);
          conserved(c);
        });
      }
    }

    test(`${window}: ${label} initial counters cannot imply initial idle or early self`, t => {
      const first = point(.95);
      for (const field of COUNTERS) first[field] = value;
      const c = fixture(t, window)([first], { early: true });
      near(c.selfFraction, 0, 'initial self is not proven');
      near(c.otherFraction, 0, 'initial other is not proven');
      near(c.unknownFraction + c.untrackedInitialFraction, .05, 'initial missing attribution');
      assert.equal(c.hasSurgeAlert, false);
      conserved(c);
    });
  }

  for (const position of ['first', 'middle', 'last']) {
    test(`${window}: null fraction at ${position} is ignored`, t => {
      const points = [point(1), point(.8)];
      points.splice({ first: 0, middle: 1, last: 2 }[position], 0, point(null));
      const c = fixture(t, window)(points);
      assert.equal(c.sampleCount, 2, 'null fraction must not be persisted as exhausted quota');
      near(c.remainingFraction, .8, 'last valid remaining');
      near(c.totalUsedFraction, .2, 'valid net used');
      near(c.otherFraction, .2, 'valid explicit zero counters retain idle attribution');
      conserved(c);
    });
  }

  test(`${window}: 100 sub-epsilon drops conserve their cumulative used amount`, t => {
    const c = fixture(t, window)(Array.from({ length: 101 }, (_, i) =>
      point(1 - i * .000009, i, i * 10, i * .001)));
    near(c.totalUsedFraction, .0009, 'small cumulative used');
    conserved(c);
    assert.equal(c.hasSurgeAlert, false);
  });

  test(`${window}: initial sub-epsilon consumption remains in the bar budget`, t => {
    const c = fixture(t, window)([point(1 - .000009, 1, 10, .001)]);
    near(c.totalUsedFraction, .000009, 'small initial used');
    conserved(c);
  });

  test(`${window}: explicit zero counters still identify real idle surge`, t => {
    const c = fixture(t, window)([point(1), point(.7)]);
    near(c.otherFraction, .3, 'real other consumption');
    near(c.unknownFraction, 0, 'valid zeros are not missing');
    assert.equal(c.hasSurgeAlert, true);
    conserved(c);
  });

  for (const rebound of [false, true]) {
    test(`${window}: sparse counter concurrent split preserves proportions${rebound ? ' after bounce' : ''}`, t => {
      // Three clean 1% / $1 steps establish 100 USD per fraction.
      // Next 20% / $1 step must split into 1% self and 19% concurrent other.
      const points = [point(1), point(.99, 1, 100, 1), point(.98, 2, 200, 2),
        point(.97, 3, 300, 3), point(.77, 4, 400, 4)];
      if (rebound) points.push(point(.87, 4, 400, 4));
      const c = fixture(t, window)(points);
      const scale = rebound ? .13 / .23 : 1;
      assert.equal(c.hasConcurrentSplit, true);
      near(c.selfFraction, .04 * scale, 'calibrated self');
      near(c.otherFraction, .19 * scale, 'calibrated other');
      near(c.concurrentSplitOther, .19 * scale, 'concurrent amount');
      const segment = c.recentSegments.find(s => s.concurrent);
      assert.ok(segment, 'concurrent segment retained');
      near(segment.deltaFraction, .01 * scale, 'concurrent segment self');
      near(segment.otherSplitFraction, .19 * scale, 'concurrent segment other');
      near(c.recentSegments.reduce((sum, s) => sum + s.deltaFraction + (s.otherSplitFraction ?? 0), 0),
        c.totalUsedFraction, 'complete short timeline agrees with bar');
      conserved(c);
    });
  }
}
