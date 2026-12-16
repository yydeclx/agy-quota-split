// node --test scripts/test-quota-ui.mjs
// Exercise the real entry point entirely in memory with a synthetic native host.
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/app-entry.mjs', import.meta.url))],
  bundle: true, format: 'iife', target: ['es2022'], minify: true, write: false
});
const now = Date.now();
const item = {
  remainingFraction: .5, selfFraction: .2, otherFraction: .3,
  concurrentSplitOther: .1, idleOtherFraction: .2,
  cycleLocalRequests: 6, cycleLocalTokens: 5000, sampledAtMs: now,
  cycleStartMs: now - 86_400_000, resetTimeMs: now + 518_400_000
};
const labels = ['本人消耗', '并发他人', '空窗他人'];
const unavailable = ['—', '—', '—'];

function panel(weekly, fiveHour = weekly, previousWeeklies = []) {
  const pool = { pool: 'gemini', poolLabel: 'Gemini', weekly, fiveHour, previousWeeklies };
  const initialReport = { generatedAtMs: now, accounts: [{ email: 'test@example.invalid', pools: [pool] }] };
  const root = {};
  const history = {};
  const tabs = ['5h', 'weekly'].map(key => ({ getAttribute: () => key }));
  const calls = [];
  runInNewContext(bundle.outputFiles[0].text, {
    URL, URLSearchParams, TextEncoder, TextDecoder, AbortController, AbortSignal, Event, EventTarget,
    window: {
      __QUOTA_SPLIT_NATIVE__: { theme: 'light', initialReport },
      addEventListener() {},
      parent: { postMessage: msg => calls.push(msg.method) }
    },
    document: {
      documentElement: { dataset: {}, style: {} }, fonts: { ready: Promise.resolve() },
      getElementById: id => ({ root, toggleHistoryBtn: history })[id] ?? null,
      querySelector: () => null,
      querySelectorAll: selector => selector === '[data-seg]' ? tabs : []
    },
    setInterval() {}
  });
  assert.deepEqual(calls, ['rendered', 'ready']);
  return { get html() { return root.innerHTML; }, history, tabs };
}

function checkCards(html, weekly, fiveHour = weekly) {
  assert.equal((html.match(/class="metrics-grid" data-count="3"/g) || []).length, 2);
  assert.deepEqual([...html.matchAll(/class="dot [^"]+"><\/span>([^<]+)/g)].map(m => m[1]), [...labels, ...labels]);
  assert.deepEqual([...html.matchAll(/class="metric-v num [^"]+">([^<]+)/g)].map(m => m[1]), [...weekly, ...fiveHour]);
  assert.doesNotMatch(html, /NaN|Infinity|undefined|null次|校准|缓存命中|本人区间|全周期推算|其余他人|未归因消耗|追踪前耗/);
}

function checkBars(html, expected) {
  const bars = [...html.matchAll(/class="(?:ov-bar-track|seg-bar)" role="meter"[^>]+>((?:\s*<div class="seg-[^>]+><\/div>)*)/g)];
  assert.equal(bars.length, 3);
  for (const [, bar] of bars) {
    const segments = [...bar.matchAll(/class="seg-(\w+)" style="width:([^%]+)%"/g)];
    assert.deepEqual(segments.map(m => m[1]), Object.keys(expected));
    for (const [, name, width] of segments) assert.ok(Math.abs(Number(width) - expected[name]) < 1e-8, bar);
  }
}

test('both cards, overview and history use the same three amounts, with no extrapolation', () => {
  const record = {
    ...item, remainingFraction: .25, untrackedInitialFraction: .15, unknownFraction: .1,
    attributionMode: 'cost-calibrated', calibratedPoolUsd: { mid: 480, low: 400, high: 600 },
    selfConfidenceRange: { lowFraction: .15, highFraction: .25 }, selfTokenDetail: { cacheHitRate: .8 },
    estimatedSelfFraction: .4, estimatedOtherFraction: .35
  };
  const ui = panel(record, record, [record]);
  const amounts = ['-20.0%', '-10.0%', '-20.0%'];
  checkCards(ui.html, amounts);
  checkBars(ui.html, { self: 20, concurrent: 10, other: 20, untracked: 25 });
  assert.match(ui.html, /已用 75.0%.*灰纹.*25.0%/);
  assert.match(ui.html, /本机未观测到使用/);
  assert.match(ui.html, /估算.*他人/);
  ui.history.onclick();
  assert.match(ui.html, /id="toggleHistoryBtn"[^>]+aria-expanded="true"/);
  for (const [index, label] of labels.entries()) {
    assert.equal(ui.html.split(`aria-label="${label} ${amounts[index]}"`).length - 1, 2);
  }
  ui.history.onclick();
  assert.match(ui.html, /id="toggleHistoryBtn"[^>]+aria-expanded="false"/);
});

test('empty or invalid quota, snapshot and unknown consumption never become zero or idle', () => {
  checkCards(panel(null, { remainingFraction: null }).html, unavailable);
  checkCards(panel({ remainingFraction: NaN }, { remainingFraction: -1 }).html, unavailable);
  const zeros = { ...item, selfFraction: 0, otherFraction: 0, concurrentSplitOther: 0, idleOtherFraction: 0 };
  const snapshot = { ...zeros, snapshotOnly: true, sampleCount: 0, cycleLocalRequests: null, cycleLocalTokens: null };
  checkCards(panel({ ...snapshot, remainingFraction: 1 }).html, unavailable);
  for (const record of [snapshot, { ...zeros, unknownFraction: .5 }, { ...zeros, untrackedInitialFraction: .5 }]) {
    const { html } = panel(record, record, [record]);
    checkCards(html, unavailable);
    checkBars(html, { untracked: 50 });
    assert.doesNotMatch(html, /空窗他人 -|本人消耗 -|并发他人 -/);
  }
});

test('observed zeros remain visible and small nonzero amounts do not round to negative zero', () => {
  const clean = { ...item, remainingFraction: 1, selfFraction: 0, otherFraction: 0,
    concurrentSplitOther: 0, idleOtherFraction: 0, cycleLocalRequests: 0, cycleLocalTokens: 0 };
  const tiny = { ...clean, remainingFraction: .9999, selfFraction: .0001, cycleLocalRequests: 1 };
  const { html } = panel(clean, tiny);
  checkCards(html, ['0.0%', '0.0%', '0.0%'], ['&lt;0.1%', '0.0%', '0.0%']);
  assert.match(html, /aria-valuetext="已用 &lt;0.1% · 本人消耗 &lt;0.1%/);
});

test('legacy split, aggregate only and explicitly missing fields are distinct', () => {
  const { idleOtherFraction, ...legacy } = item;
  const { concurrentSplitOther, ...aggregate } = legacy;
  const { otherFraction, ...onlyFields } = item;
  const all = ['-20.0%', '-10.0%', '-20.0%'];
  checkCards(panel(legacy, onlyFields).html, all);
  const { html } = panel(aggregate);
  checkCards(html, ['-20.0%', '—', '—']);
  checkBars(html, { self: 20, untracked: 30 });
  assert.match(html, /灰纹 30.0% 未计入三项（无法区分并发与空窗）/);
  const partial = panel({ ...item, idleOtherFraction: null }).html;
  checkCards(partial, ['-20.0%', '-10.0%', '—']);
  checkBars(partial, { self: 20, concurrent: 10, untracked: 20 });
  checkCards(panel({ ...item, selfFraction: null, concurrentSplitOther: NaN }).html, ['—', '—', '-20.0%']);
});

test('a quota rebound scales each part within the used budget and retains stale marking', () => {
  const { html } = panel({ ...item, remainingFraction: .75, sampledAtMs: now - 3600_000 });
  checkCards(html, ['-10.0%', '-5.0%', '-10.0%']);
  checkBars(html, { self: 10, concurrent: 5, other: 10 });
  assert.match(html, /class="ov-pool-item" data-stale/);
  assert.match(html, /上次采样/);
});

test('segments keep split amounts separate and keep missing amounts only in tooltips', () => {
  const record = { ...item, recentSegments: [
    { kind: 'self', requests: 2, tokens: 400, deltaFraction: .2, otherSplitFraction: .1 },
    { kind: 'other', requests: 0, tokens: 0, deltaFraction: .2, surge: true },
    { kind: 'unknown', requests: null, tokens: null, deltaFraction: .075 },
    { kind: 'other', deltaFraction: .08, surge: true },
    { kind: 'other', requests: null, tokens: null, deltaFraction: null, surge: true }
  ] };
  const ui = panel(record, null);
  assert.match(ui.html, /暂无新的分段记录/);
  ui.tabs[1].onclick();
  const rows = ui.html.split('id="segmentList">')[1].split('class="hist-section')[0];
  assert.match(rows, /本人消耗 -20.00%/);
  assert.match(rows, /并发他人 -10.00%/);
  assert.match(rows, /空窗他人/);
  assert.equal(rows.split('猛刷').length - 1, 1);
  assert.match(rows, /title="[^"]*7.50%/);
  assert.doesNotMatch(rows.replace(/<[^>]+>/g, ''), /7.50%|0 次请求|NaN|null/);
  ui.tabs[0].onclick();
  assert.match(ui.html, /暂无新的分段记录/);
});
