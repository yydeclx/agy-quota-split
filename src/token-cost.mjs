import { readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

// Fixed attribution weights in USD per million tokens.
const MODEL_RATES = new Map([
  ['gemini-4-neon', { input: 3, cache: 0.15, output: 15 }],
  ['gemini-4-hydrogen', { input: 1.5, cache: 0.075, output: 7.5 }],
  ['gemini-4-argon', { input: 4, cache: 0.20, output: 20 }],
  ['gemini-4-carbon', { input: 4, cache: 0.20, output: 20 }],
  ['gemini-3-pro', { input: 2, cache: 0.20, output: 12 }],
  ['gemini-3-flash', { input: 0.5, cache: 0.05, output: 3 }],
  ['claude-opus-5-5', { input: 4, cache: 0.20, output: 20 }],
  ['claude-sonnet-5-5', { input: 2, cache: 0.10, output: 10 }],
  ['claude-opus', { input: 15, cache: 1.50, output: 75 }],
  ['claude-sonnet', { input: 3, cache: 0.30, output: 15 }]
]);

// Standard API prices and Antigravity's subscription weights are separate.
// See README for dated empirical references. Apply the change per request,
// including weeks that straddle the Carbon pricing change.
const CARBON_CHANGE_MS = Date.parse('2026-12-01T13:30:00Z');
function quotaWeight(model, startMs) {
  if (!matchesPrefix(model, 'gemini-4-carbon')) return 1;
  return startMs >= CARBON_CHANGE_MS ? 3 : 1.5;
}

const TOKEN_FIELDS = ['inputTokens', 'cacheReadTokens', 'outputTokens'];
const asArray = value => Array.isArray(value) ? value : [];
const trim = value => typeof value === 'string' ? value.trim() : '';
const normalizeEmail = value => trim(value).toLowerCase();
const validTokenCount = value => Number.isSafeInteger(value) && value >= 0;
const validRate = rate => ['input', 'cache', 'output'].every(key =>
  Number.isFinite(rate?.[key]) && rate[key] >= 0);
const modelKey = value => trim(value).toLowerCase()
  .replace(/^models\//, '').replace(/\([^)]*\)/g, '').trim().replace(/\s+/g, '-')
  .replace(/^(claude-(?:opus|sonnet|haiku)-\d+)\.(\d+)/, '$1-$2');

function readOptionalJson(directory, name) {
  try { return JSON.parse(readFileSync(join(directory, name), 'utf8')); }
  catch { return null; }
}

function modelForEvent(event) {
  const raw = trim(event.model).toLowerCase().replace(/^models\//, '');
  let model = modelKey(raw);
  model = model.replace(/^(?:gemini-)?argon(?=-|$)/, 'gemini-4-argon');
  let argon = matchesPrefix(model, 'gemini-4-argon');
  if (/^orchestrator\b/.test(raw)) {
    const target = raw.match(/\b(?:claude|gpt)[\s-][\w.-]+(?:[\s-][\w.-]+)*/)?.[0]
      || raw.match(/\bgemini[\s-]3(?:\.\d+)?[\s-]flash\b/)?.[0];
    const family = raw.match(/\b(hydrogen|neon|argon|carbon)\b/)?.[1];
    argon = family === 'argon';
    model = event.role === 'execution' ? 'gemini-4-hydrogen'
      : modelKey(target) || `gemini-4-${family || 'carbon'}`;
    if (/^(?:claude|gpt)-/.test(modelKey(target))) return { model, pool: 'claude' };
  }
  if (/^(?:claude|gpt)-/.test(model)) return { model, pool: 'claude' };
  if (model.startsWith('gemini-')) return { model, pool: argon ? 'argon' : 'gemini' };
  return null;
}

function matchesPrefix(model, prefix) {
  return model === prefix || model.startsWith(`${prefix}-`);
}

function createRateLookup(directory) {
  const local = asArray(readOptionalJson(directory, 'pricing.json')?.rates)
    .map(rate => ({ model: modelKey(rate?.model), rate }))
    .filter(({ model, rate }) => model && validRate(rate))
    .sort((a, b) => b.model.length - a.model.length);
  return (model, timestampMs) => {
    const family = model.replace(/^gemini-3\.\d+-(?=pro(?:-|$)|flash(?:-|$))/, 'gemini-3-');
    for (const [prefix, rate] of MODEL_RATES) {
      if (matchesPrefix(family, prefix)) return rate;
    }
    const saved = local.find(candidate => matchesPrefix(model, candidate.model))?.rate;
    if (!saved) return null;
    const date = new Date(timestampMs).toISOString().slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(saved.until) && validRate(saved.next) && date >= saved.until
      ? saved.next : saved;
  };
}

function indexTimeline(directory) {
  const byTime = new Map();
  for (const entry of asArray(readOptionalJson(directory, 'account-timeline.json'))) {
    const email = normalizeEmail(entry?.email);
    const sinceMs = entry?.sinceMs;
    if (!email || !Number.isFinite(sinceMs) || sinceMs < 0) continue;
    // Conflicting switches at exactly the same time cannot identify an account.
    byTime.set(sinceMs, byTime.has(sinceMs) && byTime.get(sinceMs) !== email ? '' : email);
  }
  return [...byTime].sort(([a], [b]) => a - b).map(([atMs, email]) => ({ atMs, email }));
}

function readArgonAccounts(directory) {
  const emails = new Set();
  for (const sample of asArray(readOptionalJson(directory, 'quota-samples.json'))) {
    const id = trim(sample?.id);
    const separator = id.indexOf('::');
    if (separator <= 0 || !/argon/i.test(id.slice(separator + 2)) || sample.disabled === true) continue;
    emails.add(normalizeEmail(id.slice(0, separator)));
  }
  // Only quota bucket metadata is needed from saved accounts. This also covers
  // a newly available Argon bucket that has not accumulated any checkpoints.
  for (const account of asArray(readOptionalJson(directory, 'accounts.json')?.accounts)) {
    const email = normalizeEmail(account?.email);
    if (!email || account.source === 'preview' || trim(account.id).startsWith('preview-')) continue;
    if (asArray(account.groups).some(group => asArray(group?.buckets).some(bucket =>
      bucket && bucket.disabled !== true && /argon/i.test(`${group.displayName || ''} ${bucket.bucketId || ''}`)))) {
      emails.add(email);
    }
  }
  return emails;
}

function upperBound(rows, timeMs) {
  let low = 0, high = rows.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (rows[mid].atMs <= timeMs) low = mid + 1;
    else high = mid;
  }
  return low;
}

function eventSources(directory) {
  const db = readOptionalJson(directory, 'db-events-cache.json');
  const dbFiles = db?.files && typeof db.files === 'object' ? Object.values(db.files) : [];
  return [...dbFiles.map(file => asArray(file?.events)),
    asArray(readOptionalJson(directory, 'usage-history-cache.json'))];
}

function readRequestGroups(directory, settings, remoteTimes) {
  const sources = eventSources(directory);
  const appDir = resolve(directory, '../..');
  // Mirror PowerTools' default CLI companion only for its real directory layout.
  if (settings?.includeCliUsage !== false && basename(appDir).toLowerCase() === 'antigravity' &&
      basename(directory) === 'agy-powertools' && basename(dirname(directory)) === 'plugin_data') {
    const cli = process.env.ANTIGRAVITY_CLI_DATA_DIR?.trim() ?? join(dirname(appDir), 'antigravity-cli');
    if (cli) sources.push(...eventSources(join(cli, 'plugin_data', 'agy-powertools')));
  }
  const requests = [];
  const canonicalIds = new Map();
  function canonical(id) {
    let root = id;
    while (canonicalIds.has(root)) root = canonicalIds.get(root);
    while (id !== root) {
      const next = canonicalIds.get(id);
      canonicalIds.set(id, root);
      id = next;
    }
    return root;
  }
  for (const events of sources) {
    for (const event of events) {
      if (!event || (event.source === 'cli' && settings?.includeCliUsage === false)) continue;
      if (event.isRemotePeer || event.isSshPeer) {
        const atMs = event.timestampMs + Math.max(0, Number(event.durationMs) || 0);
        const identity = modelForEvent(event);
        if (Number.isFinite(atMs) && identity) {
          const key = normalizeEmail(event.accountEmail) + '\0' + identity.pool;
          if (!remoteTimes.has(key)) remoteTimes.set(key, []);
          remoteTimes.get(key).push({ atMs });
        }
        continue;
      }
      if (!normalizeEmail(event.accountEmail) &&
          (event.unattributedExternal || ['t3', 'orca', 'acp'].includes(event.source))) continue;
      const eventId = trim(event.id);
      const requestId = trim(event.requestId) || trim(event.request_id);
      const id = eventId || requestId;
      if (!id) continue;
      // Some older/alternate producers also expose a provider request ID.
      // Link both forms before grouping so either source can omit that alias.
      if (eventId && requestId) {
        const eventRoot = canonical(eventId);
        const requestRoot = canonical(requestId);
        if (eventRoot !== requestRoot) canonicalIds.set(eventRoot, requestRoot);
      }
      requests.push({ id, event });
    }
  }
  const groups = new Map();
  for (const { id, event } of requests) {
    const key = canonical(id);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(event);
  }
  return groups.values();
}

function canonicalRequest(events, timeline, accountAtEnd) {
  let best;
  const explicitEmails = new Set();
  for (const event of events) {
    const email = normalizeEmail(event.accountEmail);
    if (email) explicitEmails.add(email);
    const startMs = event.timestampMs;
    const hasDuration = Number.isFinite(event.durationMs) && event.durationMs >= 0;
    const atMs = startMs + (hasDuration ? event.durationMs : 0);
    if (!Number.isFinite(startMs) || startMs <= 0 || !Number.isFinite(atMs) || atMs > 8.64e15) continue;
    const identity = modelForEvent(event);
    const fields = TOKEN_FIELDS.filter(key => validTokenCount(event[key]));
    const hasUsage = fields.some(key => event[key] > 0);
    const quality = (identity ? 8 : 0) + (hasUsage ? 4 : 0) + fields.length;
    // Prefer usable telemetry. For equally complete copies, the earliest start
    // keeps a later fork from moving an already recorded request into a new step.
    const strongerTiming = best && (startMs < best.startMs ||
      (startMs === best.startMs && hasDuration && !best.hasDuration));
    if (!best || quality > best.quality || (quality === best.quality && strongerTiming)) {
      best = { event, identity, startMs, atMs, quality, hasDuration };
    }
  }
  if (!best?.identity || explicitEmails.size > 1) return null;
  // Synced requests are annotated at start. The desktop-only resolver uses
  // billing time. An explicit account always wins.
  const when = accountAtEnd ? best.atMs : best.startMs;
  const email = explicitEmails.values().next().value || timeline[upperBound(timeline, when) - 1]?.email;
  return email ? { ...best, email } : null;
}

function emptyTotals() {
  return { requests: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0,
    cacheHitRate: null, weightedCostUsd: 0, unpricedRequests: 0 };
}

function addRequest(totals, request) {
  totals.requests++;
  for (const key of TOKEN_FIELDS) totals[key] += request[key];
  totals.weightedCostUsd += request.cost ?? 0;
  if (request.cost === null) totals.unpricedRequests++;
}

function finishTotals(totals) {
  const input = totals.inputTokens + totals.cacheReadTokens;
  totals.cacheHitRate = input > 0 ? totals.cacheReadTokens / input : null;
  return totals;
}

/**
 * Build a read-only snapshot of the available local request events.
 * summarize() counts requests completed in (startMs, endMs]. Token totals include
 * recorded fields from unpriced requests. Only priced requests contribute USD.
 * The caller owns checkpoint coverage checks and the checkpoint-delta fallback.
 * An empty result describes the caches, not a verified zero-usage interval.
 */
export function createTokenCostIndex(powertoolsDir) {
  const timeline = indexTimeline(powertoolsDir);
  const rateFor = createRateLookup(powertoolsDir);
  const settings = readOptionalJson(powertoolsDir, 'settings.json');
  const remoteTimes = new Map();
  const byAccount = new Map();
  let argonAccounts;
  for (const events of readRequestGroups(powertoolsDir, settings, remoteTimes)) {
    const request = canonicalRequest(events, timeline, settings?.syncEnabled === false);
    if (!request) continue;
    const { event, email, startMs, atMs, identity } = request;
    const { model } = identity;
    let { pool } = identity;
    if (pool === 'argon') {
      argonAccounts ??= readArgonAccounts(powertoolsDir);
      if (!argonAccounts.has(email)) pool = 'gemini';
    }
    const [inputTokens, cacheReadTokens, outputTokens] = TOKEN_FIELDS.map(key =>
      validTokenCount(event[key]) ? event[key] : 0);
    const rate = rateFor(model, startMs);
    // The database output counter already includes the reasoning tokens.
    const canPrice = rate && TOKEN_FIELDS.every(key => validTokenCount(event[key]));
    const cost = canPrice ? (inputTokens * rate.input + cacheReadTokens * rate.cache + outputTokens * rate.output) / 1e6 : null;
    const key = `${email}\0${pool}`;
    if (!byAccount.has(key)) byAccount.set(key, []);
    byAccount.get(key).push({ model, atMs, inputTokens, cacheReadTokens, outputTokens, weight: quotaWeight(model, startMs),
      cost: Number.isFinite(cost) ? cost : null });
  }
  for (const rows of byAccount.values()) rows.sort((a, b) => a.atMs - b.atMs);
  for (const rows of remoteTimes.values()) rows.sort((a, b) => a.atMs - b.atMs);

  return {
    hasRemote(email, pool, startMs, endMs) {
      return [normalizeEmail(email), ''].some(account => {
        const rows = remoteTimes.get(account + '\0' + pool);
        return rows && upperBound(rows, endMs) > upperBound(rows, startMs);
      });
    },
    mixedSources: !!(settings?.syncEnabled || settings?.syncSharedQuotaPool || settings?.includeT3Acp ||
      settings?.includeOrcaAcp || settings?.includeExternalAcp),
    continuous(email, pool, startMs, endMs, maxGapMs) {
      const rows = byAccount.get(normalizeEmail(email) + '\0' + pool);
      if (!rows || endMs - startMs > 2 * 3600_000) return false;
      const end = upperBound(rows, endMs);
      let previous = startMs;
      for (let i = upperBound(rows, startMs); i < end; i++) {
        if (rows[i].atMs - previous > maxGapMs) return false;
        previous = rows[i].atMs;
      }
      return endMs - previous <= maxGapMs;
    },
    summarize(email, pool, startMs, endMs) {
      const totals = emptyTotals();
      const models = new Map();
      const key = `${normalizeEmail(email)}\0${pool === '3p' ? 'claude' : pool}`;
      const rows = byAccount.get(key);
      if (rows && Number.isFinite(startMs) && Number.isFinite(endMs) && startMs < endMs) {
        const end = upperBound(rows, endMs);
        for (let i = upperBound(rows, startMs); i < end; i++) {
          const request = rows[i];
          if (!models.has(request.model)) models.set(request.model, emptyTotals());
          addRequest(totals, request);
          const model = models.get(request.model);
          addRequest(model, request);
          model.quotaCost = (model.quotaCost || 0) + (request.cost ?? 0) * request.weight;
        }
      }
      return { ...finishTotals(totals), models: [...models].map(([model, stats]) => ({
        model, ...finishTotals(stats),
        costShare: totals.weightedCostUsd > 0 ? stats.weightedCostUsd / totals.weightedCostUsd : null
      })).sort((a, b) => b.weightedCostUsd - a.weightedCostUsd || a.model.localeCompare(b.model)) };
    }
  };
}
