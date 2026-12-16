import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { createTokenCostIndex } from '../src/token-cost.mjs';

const START = Date.UTC(2026, 11, 1);
const ALICE = 'alice@example.invalid';
const BOB = 'bob@example.invalid';
const ARCHIVE = 'usage-history-cache.json';
const DB = 'db-events-cache.json';

function request(id, model, fields = {}) {
  return { id, model, timestampMs: START + 100, durationMs: 0,
    inputTokens: 1_000_000, cacheReadTokens: 0, outputTokens: 0, ...fields };
}

function fixture(t, files) {
  const temp = resolve(tmpdir());
  const directory = mkdtempSync(join(temp, 'quota-token-cost-'));
  assert.equal(dirname(resolve(directory)), temp);
  assert.ok(basename(directory).startsWith('quota-token-cost-'));
  const contents = new Map();
  t.after(() => {
    try {
      for (const [filename, original] of contents) {
        assert.equal(readFileSync(join(directory, filename), 'utf8'), original);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  for (const [filename, value] of Object.entries(files)) {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    writeFileSync(join(directory, filename), text);
    contents.set(filename, text);
  }
  return directory;
}

function dbCache(...conversations) {
  return { version: 4, files: Object.fromEntries(conversations.map((events, i) =>
    [`conversation-${i}.db`, { stamp: '0:0', events }])) };
}

function near(actual, expected) {
  assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) < 1e-10,
    `expected ${expected}, got ${actual}`);
}

test('high cache discounts, fixed rates, model shares and output including thinking', t => {
  const directory = fixture(t, {
    'account-timeline.json': [{ email: ALICE, sinceMs: 0 }],
    'pricing.json': { rates: [{ model: 'gemini-4-hydrogen', input: 60, cache: 10, output: 200 }] },
    [ARCHIVE]: [
      request('cached', 'Gemini 4 Hydrogen (Orchestrator)', {
        inputTokens: 10_000_000, cacheReadTokens: 90_000_000, outputTokens: 1_000_000,
        thinkingTokens: 800_000, responseTokens: 200_000
      }),
      request('uncached', 'gemini-4-neon-high', {
        inputTokens: 100_000_000, outputTokens: 1_000_000, thinkingTokens: 900_000
      })
    ]
  });
  const { summarize } = createTokenCostIndex(directory);
  const summary = summarize(' ALICE@EXAMPLE.INVALID ', 'gemini', START, START + 100);
  assert.equal(summary.requests, 2);
  assert.equal(summary.inputTokens, 110_000_000);
  assert.equal(summary.cacheReadTokens, 90_000_000);
  assert.equal(summary.outputTokens, 2_000_000);
  near(summary.cacheHitRate, 0.45);
  near(summary.weightedCostUsd, 344.25);
  assert.equal(summary.unpricedRequests, 0);
  const [neon, hydrogen] = summary.models;
  assert.equal(neon.model, 'gemini-4-neon-high');
  near(neon.weightedCostUsd, 315);
  assert.equal(hydrogen.model, 'gemini-4-hydrogen');
  near(hydrogen.cacheHitRate, 0.9);
  near(hydrogen.weightedCostUsd, 29.25);
  near(hydrogen.costShare, 29.25 / 344.25);
  near(neon.costShare + hydrogen.costShare, 1);
});

test('deduplicates event IDs and provider aliases before any interval aggregation', t => {
  const original = request('raw-id', 'gemini-4-neon', { timestampMs: START + 10, durationMs: 20 });
  const fork = { ...original, id: 'fork-id', request_id: 'provider-id', timestampMs: START + 150 };
  const directory = fixture(t, {
    'account-timeline.json': [{ email: ALICE, sinceMs: 0 }],
    [DB]: dbCache([{ ...original, durationMs: null }], [fork, { ...original, timestampMs: START + 70 }]),
    [ARCHIVE]: [
      { ...fork }, { ...original, requestId: 'provider-id' },
      request('unique', 'gemini-4-neon', { timestampMs: START + 80, durationMs: 20 })
    ]
  });
  const { summarize } = createTokenCostIndex(directory);
  const first = summarize(ALICE, 'gemini', START, START + 30);
  assert.equal(first.requests, 1);
  near(first.weightedCostUsd, 3);
  assert.equal(summarize(ALICE, 'gemini', START + 30, START + 100).requests, 1);
  assert.equal(summarize(ALICE, 'gemini', START + 100, START + 300).requests, 0);
  const whole = summarize(ALICE, 'gemini', START, START + 300);
  assert.equal(whole.requests, 2);
  near(whole.weightedCostUsd, 6);
});

test('scopes to the request account at start and assigns intervals at completion', t => {
  const directory = fixture(t, {
    'account-timeline.json': [{ email: BOB, sinceMs: START + 30 }, { email: ALICE, sinceMs: START + 10 }],
    [DB]: dbCache([
      request('before-timeline', 'gemini-4-neon', { timestampMs: START + 9, durationMs: 20 }),
      request('at-alice-switch', 'gemini-4-neon', { timestampMs: START + 10, durationMs: 20 }),
      request('at-bob-switch', 'gemini-4-neon', { timestampMs: START + 30, durationMs: 10 }),
      request('explicit', 'gemini-4-neon', { accountEmail: ALICE, timestampMs: START + 35 }),
      request('remote', 'gemini-4-neon', { accountEmail: ALICE, isRemotePeer: true }),
      request('ssh', 'gemini-4-neon', { isSshPeer: true }),
      request('ambiguous', 'gemini-4-neon', { accountEmail: ALICE }),
      request('ambiguous', 'gemini-4-neon', { accountEmail: BOB })
    ])
  });
  const { summarize } = createTokenCostIndex(directory);
  assert.equal(summarize(ALICE, 'gemini', START, START + 29).requests, 0);
  assert.equal(summarize(ALICE, 'gemini', START, START + 30).requests, 1);
  assert.equal(summarize(ALICE, 'gemini', START + 30, START + 100).requests, 1);
  assert.equal(summarize(BOB, 'gemini', START, START + 39).requests, 0);
  assert.equal(summarize(BOB, 'gemini', START, START + 100).requests, 1);
});

test('separates Argon only for accounts with an independent bucket and prices historical aliases', t => {
  const directory = fixture(t, {
    'quota-samples.json': [{ id: `${ALICE}::gemini-argon-weekly` }],
    'accounts.json': { accounts: [{ email: BOB, groups: [{ displayName: 'Gemini Argon', buckets: [{ disabled: true }] }] }] },
    [ARCHIVE]: [
      request('a-argon', 'Gemini 4 Argon (High)', { accountEmail: ALICE }),
      request('b-argon', 'gemini-4-argon', { accountEmail: BOB }),
      request('carbon', 'Gemini 4 Carbon', { accountEmail: ALICE }),
      request('flash', 'Gemini 3.8 Flash', { accountEmail: ALICE }),
      request('pro', 'gemini-3.1-pro-preview', { accountEmail: ALICE }),
      request('opus', 'Claude Opus 5.5', { accountEmail: ALICE }),
      request('sonnet', 'claude-sonnet-5-5', { accountEmail: ALICE })
    ]
  });
  const { summarize } = createTokenCostIndex(directory);
  const query = (email, pool) => summarize(email, pool, START, START + 100);
  near(query(ALICE, 'argon').weightedCostUsd, 4);
  near(query(ALICE, 'gemini').weightedCostUsd, 6.5);
  near(query(BOB, 'gemini').weightedCostUsd, 4);
  assert.equal(query(BOB, 'argon').requests, 0);
  near(query(ALICE, 'claude').weightedCostUsd, 6); // Opus 5.5 + Sonnet 5.5, not legacy rates
  assert.deepEqual(query(ALICE, 'claude'), query(ALICE, '3p'));
});

test('uses the longest valid local pricing prefix and reports unpriced requests separately', t => {
  const directory = fixture(t, {
    'pricing.json': { rates: [
      { model: 'gpt-5', input: 2, cache: 0.2, output: 10 },
      { model: 'gpt-5-mini', input: 1, cache: 0.1, output: 5,
        until: '2026-12-01', next: { input: 3, cache: 0.3, output: 15 } },
      { model: 'gpt-5-mini-bad', input: -1, cache: 0.1, output: 5 },
      { model: 'gpt-50', input: 10, output: 50 }
    ] },
    [ARCHIVE]: '{corrupt',
    [DB]: dbCache([
      request('before-price-change', 'GPT-5-mini-high', { accountEmail: ALICE, timestampMs: START - 1 }),
      request('after-price-change', 'gpt-5-mini-bad', { accountEmail: ALICE, cacheReadTokens: 1_000_000, outputTokens: 1_000_000 }),
      request('unknown-price', 'gpt-50', { accountEmail: ALICE }),
      request('partial-tokens', 'gpt-5', { accountEmail: ALICE, outputTokens: null })
    ])
  });
  const { summarize } = createTokenCostIndex(directory);
  const summary = summarize(ALICE, '3p', START - 10, START + 100);
  assert.equal(summary.requests, 4);
  assert.equal(summary.unpricedRequests, 2);
  near(summary.weightedCostUsd, 19.3);
  near(summary.models.find(model => model.model === 'gpt-50').costShare, 0);
  const solelyUnpriced = summarize(ALICE, '3p', START, START + 100).models.find(model => model.model === 'gpt-5');
  assert.equal(solelyUnpriced.unpricedRequests, 1);
  assert.equal(solelyUnpriced.inputTokens, 1_000_000);
  const unpricedInterval = summarize(ALICE, '3p', START + 99, START + 100);
  assert.equal(unpricedInterval.outputTokens, 1_000_000);
});

test('a missing cache or unattributed event cannot prove zero usage or fabricate checkpoint tokens', t => {
  const directory = fixture(t, {
    [ARCHIVE]: [
      request('unknown-account', 'gemini-4-neon'),
      request('unknown-price', 'gpt-50', { accountEmail: ALICE })
    ],
    'quota-samples.json': [{ id: `${ALICE}::gemini-weekly`, checkpoints: [
      { atMs: START, observedRequests: 0, observedCost: 0, observedTokens: 0 },
      { atMs: START + 100, observedRequests: 1, observedCost: 3, observedTokens: 1_000_000 }
    ] }]
  });
  const { summarize } = createTokenCostIndex(directory);
  assert.deepEqual(summarize(ALICE, 'gemini', START, START + 100), {
    requests: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0,
    cacheHitRate: null, weightedCostUsd: 0, models: [], unpricedRequests: 0
  });
  const unpriced = summarize(ALICE, 'claude', START, START + 100);
  assert.equal(unpriced.requests, 1);
  assert.equal(unpriced.unpricedRequests, 1);
  assert.equal(unpriced.inputTokens, 1_000_000);
  assert.equal(unpriced.weightedCostUsd, 0);
  assert.equal(unpriced.models[0].costShare, null);
});

test('Carbon weights are date-aware and never double charge cache or reasoning tokens', t => {
  const change = Date.parse('2026-12-01T13:30:00Z');
  const directory = fixture(t, {
    'account-timeline.json': [{ email: ALICE, sinceMs: 0 }],
    [DB]: dbCache([
      request('old', 'Gemini 4 Carbon', { timestampMs: change - 1, durationMs: 10 }),
      request('recent', 'Gemini 4 Carbon', { timestampMs: change, inputTokens: 1_000_000,
        cacheReadTokens: 1_000_000, outputTokens: 1_000_000, thinkingTokens: 500_000 }),
      request('agent', 'Orchestrator (Carbon)', { timestampMs: change, role: 'execution' })
    ])
  });
  const all = createTokenCostIndex(directory).summarize(ALICE, 'gemini', change - 2, change + 10);
  near(all.weightedCostUsd, 4 + 24.2 + 1.5);
  near(all.models.find(m => m.model === 'gemini-4-carbon').quotaCost, 4 * 1.5 + 24.2 * 3);
  near(all.models.find(m => m.model === 'gemini-4-hydrogen').quotaCost, 1.5);
});

test('desktop and CLI caches share an ID namespace and respect the CLI switch', t => {
  const temp = resolve(tmpdir());
  const root = mkdtempSync(join(temp, 'quota-cli-'));
  assert.equal(dirname(resolve(root)), temp);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, 'antigravity', 'plugin_data', 'agy-powertools');
  const cli = join(root, 'antigravity-cli', 'plugin_data', 'agy-powertools');
  const previous = process.env.ANTIGRAVITY_CLI_DATA_DIR;
  delete process.env.ANTIGRAVITY_CLI_DATA_DIR;
  t.after(() => {
    if (previous !== undefined) process.env.ANTIGRAVITY_CLI_DATA_DIR = previous;
  });
  for (const dir of [directory, cli]) mkdirSync(dir, { recursive: true });
  const duplicate = request('desk', 'Gemini 4 Neon', { accountEmail: ALICE });
  const local = request('cli', 'Gemini 4 Carbon', { accountEmail: ALICE, source: 'cli' });
  writeFileSync(join(directory, DB), JSON.stringify(dbCache([duplicate])));
  writeFileSync(join(cli, ARCHIVE), JSON.stringify([duplicate, local]));
  for (const enabled of [true, false]) {
    writeFileSync(join(directory, 'settings.json'), JSON.stringify({ includeCliUsage: enabled }));
    const all = createTokenCostIndex(directory).summarize(ALICE, 'gemini', START, START + 200);
    assert.equal(all.requests, enabled ? 2 : 1);
    near(all.weightedCostUsd, enabled ? 7 : 3);
  }
});

test('desktop-only fallback follows the account at completion and rejects unattributed external work', t => {
  const directory = fixture(t, {
    'settings.json': { syncEnabled: false },
    'account-timeline.json': [{ email: ALICE, sinceMs: START }, { email: BOB, sinceMs: START + 50 }],
    [ARCHIVE]: [
      request('switch', 'Gemini 4 Neon', { timestampMs: START + 20, durationMs: 40 }),
      request('unattributed', 'Gemini 4 Neon', { source: 'acp' }),
      request('peer', 'Gemini 4 Neon', { isSshPeer: true, accountEmail: BOB })
    ]
  });
  const index = createTokenCostIndex(directory);
  assert.equal(index.summarize(ALICE, 'gemini', START, START + 150).requests, 0);
  assert.equal(index.summarize(BOB, 'gemini', START, START + 150).requests, 1);
  assert.ok(index.hasRemote(BOB, 'gemini', START, START + 150));
});
