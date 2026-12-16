import { statSync } from 'node:fs';
import { readJson, readLedger, withLedgerLock, writeJsonAtomic } from './ledger-storage.mjs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { reconcileQuota } from './quota-breakdown.mjs';
import { readQuotaSnapshots, mergeQuotaSnapshot } from './quota-snapshots.mjs';
import { createTokenCostIndex } from './token-cost.mjs';
import { calibratePoolCapacity, allocateDebits, pairedEvidence, poolCapacityForWindow } from './attribution-calibration.mjs';

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const RETENTION_MS = 35 * 24 * 60 * 60 * 1000; // Keep ~5 weeks for historical weekly summaries
const MAX_POINTS_PER_CYCLE = 2500;
const MIN_FRAC_EPS = 1e-5;

export function defaultPowertoolsDataDir() {
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-powertools');
}

export function defaultLedgerDataDir() {
  return process.env.PLUGIN_DATA || join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-quota-split');
}

export function getSamplesMtimeMs(powertoolsDir = defaultPowertoolsDataDir()) {
  try {
    return statSync(join(powertoolsDir, 'quota-samples.json')).mtimeMs || 0;
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
}

export function getArchiveStamp(powertoolsDir = defaultPowertoolsDataDir()) {
  const versions = ['quota-samples.json', 'account-timeline.json'].map(name => {
    const file = statSync(join(powertoolsDir, name), { bigint: true, throwIfNoEntry: false });
    return file ? `${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}` : '-';
  });
  return JSON.stringify(['coverage-v1', powertoolsDir, ...versions]);
}

function normalizeEmail(value) {
  return typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : '';
}

function parseEntryId(rawId = '') {
  const idx = rawId.indexOf('::');
  if (idx < 0) return { email: 'default', bucketId: rawId };
  return {
    email: normalizeEmail(rawId.slice(0, idx)) || 'default',
    bucketId: rawId.slice(idx + 2)
  };
}

function classifyBucket(bucketId = '') {
  const lower = String(bucketId).toLowerCase();
  const isWeekly = lower.includes('weekly');
  let pool = 'other';
  let poolLabel = bucketId;
  if (lower.includes('argon')) {
    pool = 'argon';
    poolLabel = 'Gemini Argon';
  } else if (lower.includes('gemini')) {
    pool = 'gemini';
    poolLabel = 'Gemini';
  } else if (lower.includes('3p') || lower.includes('claude') || lower.includes('gpt')) {
    pool = 'claude';
    poolLabel = 'Claude / GPT';
  }
  return {
    pool,
    poolLabel,
    window: isWeekly ? 'weekly' : '5h',
    windowLabel: isWeekly ? '本轮周限额（7天）' : '当前 5 小时窗口'
  };
}

function sanitizePoint(cp) {
  if (!cp || typeof cp !== 'object') return null;
  const atMs = cp.atMs;
  const fraction = cp.fraction;
  const observedCost = cp.observedCost;
  const observedTokens = cp.observedTokens;
  const observedRequests = cp.observedRequests;
  if (!Number.isFinite(atMs) || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) return null;
  return {
    atMs,
    fraction,
    observedCost: Number.isFinite(observedCost) && observedCost >= 0 ? observedCost : null,
    observedTokens: Number.isFinite(observedTokens) && observedTokens >= 0 ? observedTokens : null,
    observedRequests: Number.isSafeInteger(observedRequests) && observedRequests >= 0 ? observedRequests : null,
    unpricedRequests: Number.isSafeInteger(cp.unpricedRequests) && cp.unpricedRequests >= 0 ? cp.unpricedRequests : null,
    pricingMode: ['standard', 'promo'].includes(cp.pricingMode) ? cp.pricingMode : null,
    scope: /^[01]{5}$/.test(cp.scope) ? cp.scope : null
  };
}

function mergePoints(existingPoints = [], incomingPoints = []) {
  const byTime = new Map();
  for (const raw of [...existingPoints, ...incomingPoints]) {
    const pt = sanitizePoint(raw);
    if (!pt) continue;
    const prev = byTime.get(pt.atMs);
    if (!prev || pt.observedRequests >= prev.observedRequests) {
      byTime.set(pt.atMs, pt);
    }
  }
  const sorted = [...byTime.values()].sort((a, b) => a.atMs - b.atMs);
  const compact = [];
  for (const pt of sorted) {
    const prev = compact[compact.length - 1];
    if (
      prev &&
      prev.fraction === pt.fraction &&
      prev.observedRequests === pt.observedRequests &&
      prev.observedTokens === pt.observedTokens &&
      prev.observedCost === pt.observedCost &&
      prev.unpricedRequests === pt.unpricedRequests &&
      prev.pricingMode === pt.pricingMode && prev.scope === pt.scope
    ) {
      continue;
    }
    compact.push(pt);
  }
  return compact.slice(-MAX_POINTS_PER_CYCLE);
}

function normalizeAccountMeta(rawMeta, legacyAliases) {
  const out = {};
  if (legacyAliases && typeof legacyAliases === 'object') {
    for (const [k, v] of Object.entries(legacyAliases)) {
      const email = normalizeEmail(k);
      if (email && typeof v === 'string' && v.trim()) {
        out[email] = { alias: v.trim().slice(0, 24), monthlyFee: null, renewDate: '' };
      }
    }
  }
  if (rawMeta && typeof rawMeta === 'object') {
    for (const [k, v] of Object.entries(rawMeta)) {
      const email = normalizeEmail(k);
      if (!email || !v || typeof v !== 'object') continue;
      const alias = typeof v.alias === 'string' ? v.alias.trim().slice(0, 24) : (out[email]?.alias || '');
      const feeNum = v.monthlyFee === '' || v.monthlyFee == null ? null : Number(v.monthlyFee);
      const monthlyFee = Number.isFinite(feeNum) && feeNum >= 0 && feeNum <= 99999 ? Math.round(feeNum * 100) / 100 : null;
      const renewDate = typeof v.renewDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v.renewDate.trim()) ? v.renewDate.trim() : '';
      if (alias || monthlyFee != null || renewDate) {
        out[email] = { alias, monthlyFee, renewDate };
      }
    }
  }
  return out;
}

export function syncLedger({
  powertoolsDir = defaultPowertoolsDataDir(),
  ledgerDir = defaultLedgerDataDir(),
  now = Date.now()
} = {}) {
  const samplesPath = join(powertoolsDir, 'quota-samples.json');
  const timelinePath = join(powertoolsDir, 'account-timeline.json');
  const ledgerPath = join(ledgerDir, 'ledger.json');

  const cutoffMs = now - RETENTION_MS;
  const isCurrent = (ledger, stamp) => ledger.archiveStamp === stamp &&
    Object.values(ledger.cycles).every(cycle => cycle.resetTimeMs >= cutoffMs);
  const unchanged = ledger => ({ ledger, ledgerPath, addedPoints: 0, touchedCycles: 0 });
  const before = getArchiveStamp(powertoolsDir);
  const snapshot = readLedger(ledgerPath);
  if (isCurrent(snapshot, before)) return unchanged(snapshot);

  return withLedgerLock(ledgerPath, () => {
    // Another writer may have finished while we waited. Capture input versions
    // before reading so a change during the merge is retried on the next check.
    const stamp = getArchiveStamp(powertoolsDir);
    const ledger = readLedger(ledgerPath);
    if (isCurrent(ledger, stamp)) return unchanged(ledger);
    const rawSamples = readJson(samplesPath, [], Array.isArray);
    const rawTimeline = readJson(timelinePath, [], Array.isArray);
    ledger.accountMeta = normalizeAccountMeta(ledger.accountMeta, ledger.aliases);

    let addedPoints = 0;
    let touchedCycles = 0;

    if (Array.isArray(rawSamples)) {
      for (const entry of rawSamples) {
        if (!entry || typeof entry.id !== 'string' || !Number.isFinite(entry.resetTimeMs) || entry.resetTimeMs <= 0) continue;
        const { email, bucketId } = parseEntryId(entry.id);
        const resetTimeMs = Number(entry.resetTimeMs);
        const cycleKey = `${email}::${bucketId}::${resetTimeMs}`;
        const withScope = cp => ({ ...cp, scope: [entry.includeCli !== false, entry.includeT3Acp,
          entry.includeOrcaAcp, entry.includeExternalAcp, cp?.sharedQuotaPool].map(v => v ? 1 : 0).join('') });
        const incoming = Array.isArray(entry.checkpoints) ? entry.checkpoints.map(withScope) : [];
        if (!incoming.length) continue;

        const existing = ledger.cycles[cycleKey];
        const beforeLen = existing?.points?.length || 0;
        const merged = mergePoints(existing?.points || [], incoming);
        // Pending readings are useful for the current panel but may be replaced
        // or corrected by PowerTools. Never promote them to permanent history.
        const pending = sanitizePoint(withScope(entry.pendingCheckpoint));
        const meta = classifyBucket(bucketId);

        ledger.cycles[cycleKey] = {
          key: cycleKey,
          email,
          bucketId,
          pool: meta.pool,
          poolLabel: meta.poolLabel,
          window: meta.window,
          windowLabel: meta.windowLabel,
          resetTimeMs,
          lastAtMs: Math.max(Number(entry.lastAt) || 0, merged[merged.length - 1]?.atMs || 0),
          // lastAt may be a heartbeat; keep the timestamp of actual valid quota
          // observations independently, even when identical points are compacted.
          fractionAtMs: [...(existing?.points || []), ...incoming].map(sanitizePoint)
            .reduce((latest, point) => Math.max(latest, point?.atMs || 0), existing?.fractionAtMs || 0),
          points: merged,
          ...(pending && pending.atMs > merged.at(-1)?.atMs && pending.atMs <= resetTimeMs ? { pending } : {})
        };

        if (merged.length > beforeLen) {
          addedPoints += merged.length - beforeLen;
        }
        touchedCycles++;
      }
    }

    // Prune cycles older than retention window (35 days)
    for (const key of Object.keys(ledger.cycles)) {
      const c = ledger.cycles[key];
      if (!c || (Number(c.resetTimeMs) || 0) < cutoffMs) {
        delete ledger.cycles[key];
      }
    }

    let activeEmail = '';
    if (Array.isArray(rawTimeline) && rawTimeline.length > 0) {
      const sortedTl = rawTimeline
        .filter(t => t && t.email && Number.isFinite(Number(t.sinceMs)))
        .sort((a, b) => Number(a.sinceMs) - Number(b.sinceMs));
      if (sortedTl.length > 0) {
        activeEmail = normalizeEmail(sortedTl[sortedTl.length - 1].email);
      }
    }

    ledger.archiveStamp = stamp;
    ledger.version = 2;
    ledger.updatedAtMs = now;
    if (activeEmail) ledger.activeEmail = activeEmail;

    writeJsonAtomic(ledgerPath, ledger);
    return { ledger, ledgerPath, addedPoints, touchedCycles };
  });
}

export function setAccountMeta({
  email = '',
  alias,
  monthlyFee,
  renewDate,
  ledgerDir = defaultLedgerDataDir()
} = {}) {
  const normEmail = normalizeEmail(email);
  if (!normEmail) return { ok: false };
  const ledgerPath = join(ledgerDir, 'ledger.json');
  return withLedgerLock(ledgerPath, () => {
    const ledger = readLedger(ledgerPath);
    ledger.accountMeta = normalizeAccountMeta(ledger.accountMeta, ledger.aliases);

    const prev = ledger.accountMeta[normEmail] || { alias: '', monthlyFee: null, renewDate: '' };
    const nextAlias = alias !== undefined ? String(alias || '').trim().slice(0, 24) : prev.alias;
    let nextFee = prev.monthlyFee;
    if (monthlyFee !== undefined) {
      if (monthlyFee === '' || monthlyFee === null) {
        nextFee = null;
      } else {
        const n = Number(monthlyFee);
        nextFee = Number.isFinite(n) && n >= 0 && n <= 99999 ? Math.round(n * 100) / 100 : prev.monthlyFee;
      }
    }
    let nextRenew = prev.renewDate;
    if (renewDate !== undefined) {
      const s = String(renewDate || '').trim();
      nextRenew = /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
    }

    if (!nextAlias && nextFee == null && !nextRenew) {
      delete ledger.accountMeta[normEmail];
    } else {
      ledger.accountMeta[normEmail] = { alias: nextAlias, monthlyFee: nextFee, renewDate: nextRenew };
    }

    // Keep legacy aliases map in sync
    if (!ledger.aliases || typeof ledger.aliases !== 'object') ledger.aliases = {};
    if (nextAlias) ledger.aliases[normEmail] = nextAlias;
    else delete ledger.aliases[normEmail];

    ledger.updatedAtMs = Date.now();
    writeJsonAtomic(ledgerPath, ledger);
    return { ok: true, accountMeta: ledger.accountMeta };
  });
}

function median(values) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function hasEventCoverage(detail, requests, tokens) {
  return requests > 0 && detail?.requests === requests && detail.unpricedRequests === 0 &&
    detail.inputTokens + detail.cacheReadTokens + detail.outputTokens === tokens &&
    Number.isFinite(detail.weightedCostUsd);
}

function quotaCost(detail) {
  return detail.models.reduce((sum, model) => sum + model.quotaCost, 0);
}

function prepareCycle(cycle, costIndex) {
  const pts = Array.isArray(cycle?.points) ? cycle.points.map(sanitizePoint).filter(Boolean) : [];
  if (!pts.length) return null;
  const pending = sanitizePoint(cycle.pending);
  if (pending && pending.atMs > pts.at(-1).atMs && pending.atMs <= cycle.resetTimeMs) pts.push(pending);
  const first = pts[0];
  const last = pts.at(-1);
  const windowDurationMs = cycle.window === 'weekly' ? SEVEN_DAYS_MS : FIVE_HOURS_MS;
  const cycleStartMs = cycle.resetTimeMs - windowDurationMs;
  const eventsIn = (start, end) => costIndex.summarize(cycle.email, cycle.pool,
    Math.max(cycleStartMs, start), Math.min(cycle.resetTimeMs, end));
  const allEvents = eventsIn(cycleStartMs, last.atMs);
  const covered = hasEventCoverage(allEvents, last.observedRequests, last.observedTokens);
  const makeStep = (prev, cur) => {
    const dFrac = prev.fraction - cur.fraction;
    const dReqs = cur.observedRequests - prev.observedRequests;
    const dTok = Math.max(0, cur.observedTokens - prev.observedTokens);
    const rawCost = Math.max(0, cur.observedCost - prev.observedCost);
    const detail = eventsIn(prev.atMs, cur.atMs);
    const exact = hasEventCoverage(detail, dReqs, dTok);
    const unpriced = cur.unpricedRequests !== null && (prev.unpricedRequests !== null
      ? cur.unpricedRequests !== prev.unpricedRequests : cur.unpricedRequests > 0);
    const external = costIndex.mixedSources || cur.scope?.slice(1).includes('1') ||
      costIndex.hasRemote(cycle.email, cycle.pool, prev.atMs, cur.atMs);
    const counterUncertain = ![prev.observedRequests, cur.observedRequests, prev.observedTokens,
      cur.observedTokens, prev.observedCost, cur.observedCost].every(Number.isFinite) ||
      dReqs < 0 || cur.observedTokens < prev.observedTokens || cur.observedCost < prev.observedCost ||
      (prev.scope && cur.scope && prev.scope !== cur.scope) ||
      (prev.pricingMode && cur.pricingMode && prev.pricingMode !== cur.pricingMode) ||
      (dReqs === 0 && (dTok > 0 || rawCost > 0 || detail.requests > 0)) ||
      (dReqs > 0 && !exact && (external || detail.requests > 0)) || unpriced || detail.unpricedRequests > 0;

    // Exact event coverage is local to this interval. A missing request in
    // another interval must not disable model pricing for the entire week.
    const dCost = exact ? quotaCost(detail) : rawCost;
    return { key: `${prev.atMs}:${cur.atMs}`, prev, cur, durationMs: cur.atMs - prev.atMs,
      dFrac, dReqs, dTok, dCost, rawCost, counterUncertain: !!counterUncertain,
      source: exact ? 'events' : 'counters', provisional: cur === pending,
      costBetween: exact ? (from, to) => quotaCost(eventsIn(
        Math.max(prev.atMs, from - 1), Math.min(cur.atMs, to))) : null,
      continuous: exact && cur.atMs - prev.atMs > 10 * 60_000 &&
        costIndex.continuous(cycle.email, cycle.pool, prev.atMs, cur.atMs, 10 * 60_000) };
  };
  const opening = makeStep({ ...first, atMs: Math.min(cycleStartMs, first.atMs), fraction: 1,
    observedTokens: 0, observedRequests: 0, observedCost: 0, unpricedRequests: 0 }, first);
  const steps = pts.slice(1).map((cur, i) => makeStep(pts[i], cur));
  const selfTokenDetail = covered ? { ...allEvents, source: 'events' } : {
    inputTokens: null, cacheReadTokens: null, outputTokens: null, cacheHitRate: null,
    weightedCostUsd: last.observedCost, models: [], source: 'checkpoint-counters'
  };
  return { cycle, window: cycle.window, pts, steps, cycleStartMs, eventsIn, covered, opening, selfTokenDetail };
}

// Only old captures lacking independent calibration need this fallback. A
// recent missing debit can settle in the next interval even without a rate.
function sparseAllocations(steps) {
  // API counter deltas cannot be compared to weighted subscription costs.
  const baselines = new Map();
  for (const source of ['events', 'counters']) {
    const rates = steps.filter(step => step.source === source && !step.counterUncertain &&
      !step.provisional && step.dReqs > 0 && step.dCost > 0.01 && step.dFrac >= 0.0005 && step.dFrac < 0.05)
      .map(({ dCost, dFrac }) => dCost / dFrac);
    if (rates.length >= 3) baselines.set(source, median(rates));
  }
  let pendingUntil = 0;
  const rows = steps.map(step => {
    const { dFrac, dReqs, dCost, cur, counterUncertain, deferIdle } = step;
    const row = { self: 0, concurrent: 0, idle: 0, unknown: 0 };
    if (counterUncertain || step.durationMs > 10 * 60_000) pendingUntil = 0;
    if (dFrac <= 0) {
      if (!counterUncertain && dReqs > 0) pendingUntil = cur.atMs + 10 * 60_000;
      return row;
    }
    if (counterUncertain || (dReqs > 0 && cur.pricingMode && !(dCost > 0)) ||
        (dReqs === 0 && (deferIdle || cur.atMs <= pendingUntil))) row.unknown = dFrac;
    else if (dReqs === 0) row.idle = dFrac;
    else {
      const baseline = baselines.get(step.source);
      const expected = baseline && dCost > 0 ? dCost / baseline : dFrac;
      row.self = dFrac >= 0.04 && expected < dFrac * 0.4 ? Math.max(0.0005, expected) : dFrac;
      row.concurrent = dFrac - row.self;
    }
    pendingUntil = 0;
    return row;
  });
  return { rows, baseline: baselines.get(steps[0].source) };
}

function analyzeCycle(prepared, now, calibratedPoolUsd, evidence = null) {
  const { cycle, pts, steps, cycleStartMs, eventsIn, opening, selfTokenDetail } = prepared;
  const first = pts[0];
  const last = pts.at(-1);
  const remainingFraction = last.fraction;
  const totalUsedFraction = Math.max(0, 1 - remainingFraction);
  const isExpired = cycle.resetTimeMs <= now;
  const rawInitialDrop = Math.max(0, 1 - first.fraction);
  const openingUnknown = opening.counterUncertain || (first.observedRequests === 0 &&
    first.pricingMode && first.atMs - cycleStartMs > 15 * 60_000);
  const prior = !openingUnknown && first.observedRequests > 0 &&
    (first.atMs < cycleStartMs - 60_000 || first.atMs - cycleStartMs > 15 * 60_000 || rawInitialDrop >= 0.08);
  const knownOpening = prior && opening.source === 'events' && calibratedPoolUsd?.source === 'events' &&
    calibratedPoolUsd.stable && opening.dCost > 0;
  const timeline = [opening, ...steps].map((step, i) => ({
    ...step,
    // The live dashboard may be one DB scan ahead of the request cache.
    // Until the next scan, leave an unmatched recent idle debit unassigned.
    deferIdle: !isExpired && step.cur === last && !!step.cur.pricingMode && now - last.atMs < 90_000,
    openingBalance: i === 0 && knownOpening,
    counterUncertain: step.counterUncertain || (i === 0 && (openingUnknown || (prior && !knownOpening))) ||
      (step.dReqs > 0 && calibratedPoolUsd && (step.source === 'counters'
        ? calibratedPoolUsd.source !== 'counters'
        : calibratedPoolUsd.source === 'counters' && Math.abs(step.dCost - step.rawCost) > 1e-6))
  }));
  const legacy = calibratedPoolUsd ? null : sparseAllocations(timeline);
  const allocations = calibratedPoolUsd ? allocateDebits(timeline, calibratedPoolUsd.mid,
    calibratedPoolUsd.source === 'events' && calibratedPoolUsd.stable,
    cycle.window === 'weekly' ? evidence : null, cycle.window) : legacy.rows;
  if (legacy) {
    // Preserve the opening balance separately. A recovery beyond it must
    // cancel all post-opening debits before reducing the opening balance.
    const openingBudget = Math.min(totalUsedFraction, rawInitialDrop);
    const gross = steps.reduce((sum, step) => sum + Math.max(0, step.dFrac), 0);
    for (const [i, row] of allocations.entries()) {
      const available = i ? totalUsedFraction - openingBudget : openingBudget;
      const charged = i ? gross : rawInitialDrop;
      if (charged > available) for (const key of Object.keys(row)) row[key] *= available / charged;
    }
  }
  let trackedSelfFraction = 0;
  let trackedOtherFraction = 0;
  let unknownFraction = 0;
  let concurrentSplitOther = 0;
  let trackedSelfTokens = 0;
  let trackedSelfRequests = 0;
  let trackedSelfCost = 0;
  let comparableCost = 0, comparableFraction = 0;
  let hasSurgeAlert = false;
  let untrackedInitialFraction = 0;
  let estimatedPreSelfFraction = null;
  const rawSegments = [];

  for (const [i, step] of timeline.entries()) {
    const { prev, cur, dReqs, dTok } = step;
    const { self, concurrent, idle, unknown } = allocations[i];
    const base = { startMs: prev.atMs, endMs: cur.atMs, concurrent: false, surge: false };
    if (i === 0 && prior) {
      untrackedInitialFraction = unknown;
      if (!knownOpening) continue;
    }
    if (unknown > 0 && !(i === 0 && prior)) {
      unknownFraction += unknown;
      rawSegments.push({ ...base, kind: 'unknown', deltaFraction: unknown, requests: null, tokens: null, costUsd: null });
    }
    if (self > 0 || concurrent > 0 || (calibratedPoolUsd && dReqs > 0 && !step.counterUncertain && step.dCost > 0)) {
      trackedSelfFraction += self;
      trackedOtherFraction += concurrent;
      concurrentSplitOther += concurrent;
      trackedSelfTokens += dTok;
      trackedSelfRequests += dReqs;
      trackedSelfCost += step.rawCost;
      if (step.source === opening.source) {
        comparableCost += step.dCost;
        comparableFraction += self;
      }
      rawSegments.push({ ...base, kind: 'self', deltaFraction: self, otherSplitFraction: concurrent,
        requests: dReqs, tokens: dTok, costUsd: step.rawCost, concurrent: concurrent > 0 });
    }
    if (idle > 0) {
      trackedOtherFraction += idle;
      // The opening balance is not a timed idle segment and cannot trigger a surge.
      if (i > 0) rawSegments.push({ ...base, kind: 'other', deltaFraction: idle, requests: 0, tokens: 0, costUsd: 0 });
    }
  }

  const mergedSegments = [];
  for (const seg of rawSegments) {
    const prev = mergedSegments.at(-1);
    if (prev && prev.kind === seg.kind && seg.startMs - prev.endMs <= 30 * 60_000 &&
        seg.endMs - seg.startMs <= 30 * 60_000 && prev.concurrent === seg.concurrent) {
      prev.endMs = seg.endMs;
      prev.deltaFraction += seg.deltaFraction;
      prev.otherSplitFraction = (prev.otherSplitFraction || 0) + (seg.otherSplitFraction || 0);
      for (const field of ['requests', 'tokens', 'costUsd']) {
        prev[field] = Number.isFinite(prev[field]) && Number.isFinite(seg[field]) ? prev[field] + seg[field] : null;
      }
    } else {
      mergedSegments.push({ ...seg });
    }
  }

  // Alerts use final post-refund amounts, including the sparse path.
  for (const seg of mergedSegments) {
    if (seg.kind !== 'other') continue;
    const hours = Math.max(0.05, (seg.endMs - seg.startMs) / 3_600_000);
    if (seg.deltaFraction >= 0.15 || (seg.deltaFraction >= 0.08 && seg.deltaFraction / hours >= 0.15)) {
      seg.surge = true;
      hasSurgeAlert = true;
    }
  }
  if (prior && !knownOpening && opening.dCost > 0) {
    const sameUnit = calibratedPoolUsd && (calibratedPoolUsd.source === 'counters') === (opening.source === 'counters');
    const capacity = sameUnit ? calibratedPoolUsd.mid : (comparableFraction >= 0.003 && comparableCost > 0
      ? comparableCost / comparableFraction : legacy?.baseline);
    if (capacity > 0) estimatedPreSelfFraction = Math.min(untrackedInitialFraction, opening.dCost / capacity);
  }

  const totalOtherConfirmed = trackedOtherFraction;
  const totalSelfConfirmed = trackedSelfFraction;
  const selfConfidenceRange = calibratedPoolUsd ? {
    lowFraction: totalSelfConfirmed * calibratedPoolUsd.mid / calibratedPoolUsd.high,
    midFraction: totalSelfConfirmed,
    highFraction: Math.min(totalSelfConfirmed + concurrentSplitOther,
      totalSelfConfirmed * calibratedPoolUsd.mid / calibratedPoolUsd.low)
  } : null;
  const estimatedSelfTotalFraction =
    unknownFraction > MIN_FRAC_EPS ? null : estimatedPreSelfFraction != null
      ? Math.min(totalUsedFraction, totalSelfConfirmed + estimatedPreSelfFraction)
      : (untrackedInitialFraction <= MIN_FRAC_EPS ? totalSelfConfirmed : null);
  const estimatedOtherTotalFraction =
    estimatedSelfTotalFraction != null
      ? Math.max(0, totalUsedFraction - estimatedSelfTotalFraction)
      : null;

  const analyzed = reconcileQuota({
    key: cycle.key,
    email: cycle.email,
    bucketId: cycle.bucketId,
    pool: cycle.pool,
    poolLabel: cycle.poolLabel,
    window: cycle.window,
    windowLabel: cycle.windowLabel,
    resetTimeMs: cycle.resetTimeMs,
    cycleStartMs,
    lastAtMs: cycle.lastAtMs,
    fractionAtMs: Math.max(cycle.fractionAtMs || 0, last.atMs),
    sampledAtMs: Math.max(cycle.lastAtMs || 0, last.atMs),
    quotaSource: 'samples',
    firstObservedAtMs: first.atMs,
    isExpired,
    sampleCount: pts.length,
    remainingFraction,
    totalUsedFraction,
    selfFraction: totalSelfConfirmed,
    otherFraction: totalOtherConfirmed,
    concurrentSplitOther,
    attributionMode: calibratedPoolUsd ? 'cost-calibrated' : 'raw-fallback',
    calibratedPoolUsd,
    selfConfidenceRange,
    selfTokenDetail,
    untrackedInitialFraction,
    unknownFraction,
    estimatedSelfFraction: estimatedSelfTotalFraction,
    estimatedOtherFraction: estimatedOtherTotalFraction,
    hasSurgeAlert,
    cycleLocalRequests: last.observedRequests,
    cycleLocalTokens: last.observedTokens,
    cycleLocalCostUsd: last.observedCost,
    trackedSelfRequests,
    trackedSelfTokens,
    trackedSelfCostUsd: trackedSelfCost,
    recentSegments: mergedSegments
  });
  analyzed.recentSegments = analyzed.recentSegments.slice(-8).reverse().map(segment => {
    if (segment.kind !== 'self') return segment;
    const detail = eventsIn(segment.startMs, segment.endMs);
    return hasEventCoverage(detail, segment.requests, segment.tokens) ? { ...segment, selfTokenDetail: detail } : segment;
  });
  return analyzed;
}

function summarizeHistoryCycle(analyzed) {
  return {
    key: analyzed.key,
    cycleStartMs: analyzed.cycleStartMs,
    resetTimeMs: analyzed.resetTimeMs,
    remainingFraction: analyzed.remainingFraction,
    totalUsedFraction: analyzed.totalUsedFraction,
    selfFraction: analyzed.selfFraction,
    otherFraction: analyzed.otherFraction,
    untrackedInitialFraction: analyzed.untrackedInitialFraction,
    unknownFraction: analyzed.unknownFraction,
    attributionMode: analyzed.attributionMode,
    concurrentSplitOther: analyzed.concurrentSplitOther,
    idleOtherFraction: analyzed.idleOtherFraction,
    calibratedPoolUsd: analyzed.calibratedPoolUsd,
    selfConfidenceRange: analyzed.selfConfidenceRange,
    estimatedSelfFraction: analyzed.estimatedSelfFraction,
    estimatedOtherFraction: analyzed.estimatedOtherFraction,
    hasSurgeAlert: analyzed.hasSurgeAlert,
    cycleLocalRequests: analyzed.cycleLocalRequests,
    cycleLocalTokens: analyzed.cycleLocalTokens
  };
}

function computeDaysToRenew(renewDate, now) {
  if (!renewDate || !/^\d{4}-\d{2}-\d{2}$/.test(renewDate)) return null;
  const [y, m, d] = renewDate.split('-').map(Number);
  const target = new Date(y, m - 1, d, 23, 59, 59, 999).getTime();
  const todayStart = new Date(now);
  todayStart.setHours(0, 0, 0, 0);
  return Math.floor((target - todayStart.getTime()) / (24 * 60 * 60 * 1000));
}

export function buildQuotaReport({
  powertoolsDir = defaultPowertoolsDataDir(),
  ledgerDir = defaultLedgerDataDir(),
  now = Date.now(),
  emailFilter = ''
} = {}) {
  const snapshots = readQuotaSnapshots(powertoolsDir);
  const savedAccounts = new Set(snapshots.map(account => account.email));
  const { ledger, ledgerPath, addedPoints } = syncLedger({ powertoolsDir, ledgerDir, now });
  const filterNorm = normalizeEmail(emailFilter);
  const metaMap = normalizeAccountMeta(ledger.accountMeta, ledger.aliases);
  const costIndex = createTokenCostIndex(powertoolsDir);
  const groups = new Map();
  const preparedCycles = [];
  for (const cycle of Object.values(ledger.cycles || {})) {
    if (!cycle?.email || (filterNorm && cycle.email !== filterNorm)) continue;
    const prepared = prepareCycle(cycle, costIndex);
    if (!prepared) continue;
    const group = `${cycle.email}::${cycle.pool}`;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(prepared);
    preparedCycles.push({ prepared, group });
  }
  const plans = new Map(snapshots.map(account => [account.email, account.plan]));
  const capacities = new Map([...groups].map(([group, cycles]) => {
    const { email, pool } = cycles[0].cycle;
    return [group, calibratePoolCapacity(cycles, pool === 'gemini' ? plans.get(email) : null)];
  }));
  const evidence = new Map([...groups].map(([key, cycles]) => [key, pairedEvidence(cycles, capacities.get(key))]));

  const byEmail = new Map();
  for (const { prepared, group } of preparedCycles) {
    const { cycle } = prepared;
    const analyzed = analyzeCycle(prepared, now,
      poolCapacityForWindow(capacities.get(group), cycle.window, groups.get(group), prepared), evidence.get(group));

    if (!byEmail.has(cycle.email)) {
      const m = metaMap[cycle.email] || { alias: '', monthlyFee: null, renewDate: '' };
      byEmail.set(cycle.email, {
        email: cycle.email,
        alias: m.alias || '',
        monthlyFee: m.monthlyFee,
        renewDate: m.renewDate || '',
        daysToRenew: computeDaysToRenew(m.renewDate, now),
        isActive: cycle.email === ledger.activeEmail,
        lastAtMs: 0,
        pools: new Map()
      });
    }
    const acct = byEmail.get(cycle.email);
    acct.lastAtMs = Math.max(acct.lastAtMs, analyzed.lastAtMs);

    const poolKey = analyzed.pool;
    if (!acct.pools.has(poolKey)) {
      acct.pools.set(poolKey, {
        pool: poolKey,
        poolLabel: analyzed.poolLabel,
        weekly: null,
        fiveHour: null,
        allWeeklies: []
      });
    }
    const poolObj = acct.pools.get(poolKey);
    if (analyzed.window === 'weekly') {
      poolObj.allWeeklies.push(analyzed);
    }

    const slot = analyzed.window === 'weekly' ? 'weekly' : 'fiveHour';
    const existing = poolObj[slot];
    const chooseNew =
      !existing ||
      (!analyzed.isExpired && existing.isExpired) ||
      (analyzed.isExpired === existing.isExpired &&
        (analyzed.resetTimeMs > existing.resetTimeMs ||
          (analyzed.resetTimeMs === existing.resetTimeMs && analyzed.lastAtMs > existing.lastAtMs)));

    if (chooseNew) {
      poolObj[slot] = analyzed;
    }
  }

  // Public quota snapshots include full buckets omitted from checkpoint history.
  // Merge only into the report: they are not historical usage evidence.
  for (const snapshot of snapshots) {
    if (filterNorm && snapshot.email !== filterNorm) continue;
    if (!byEmail.has(snapshot.email)) {
      const m = metaMap[snapshot.email] || {};
      byEmail.set(snapshot.email, { email: snapshot.email, alias: m.alias || '',
        monthlyFee: m.monthlyFee ?? null, renewDate: m.renewDate || '',
        daysToRenew: computeDaysToRenew(m.renewDate, now),
        isActive: snapshot.email === ledger.activeEmail || (!ledger.activeEmail && snapshot.active),
        lastAtMs: 0, pools: new Map() });
    }
    const acct = byEmail.get(snapshot.email);
    acct.lastAtMs = Math.max(acct.lastAtMs, snapshot.sampledAtMs);
    for (const bucket of snapshot.buckets) {
      const classification = classifyBucket(bucket.bucketId);
      if (!acct.pools.has(classification.pool)) acct.pools.set(classification.pool,
        { pool: classification.pool, poolLabel: classification.poolLabel, weekly: null, fiveHour: null, allWeeklies: [] });
      const pool = acct.pools.get(classification.pool);
      const slot = classification.window === 'weekly' ? 'weekly' : 'fiveHour';
      pool[slot] = { ...mergeQuotaSnapshot(pool[slot], { ...bucket, window: classification.window }, snapshot, now), ...classification };
    }
  }
  const poolOrder = { gemini: 0, claude: 1, argon: 2, other: 3 };
  const accounts = [...byEmail.values()]
    .map(a => ({
      email: a.email,
      alias: a.alias,
      monthlyFee: a.monthlyFee,
      renewDate: a.renewDate,
      daysToRenew: a.daysToRenew,
      isActive: a.isActive,
      isManaged: savedAccounts.has(a.email),
      lastAtMs: a.lastAtMs,
      pools: [...a.pools.values()]
        .map(p => {
          const curWeeklyKey = p.weekly?.key || '';
          const previousWeeklies = p.allWeeklies
            .filter(w => w.key !== curWeeklyKey)
            .sort((x, y) => y.resetTimeMs - x.resetTimeMs)
            .slice(0, 4)
            .map(summarizeHistoryCycle);
          return {
            pool: p.pool,
            poolLabel: p.poolLabel,
            weekly: p.weekly,
            fiveHour: p.fiveHour,
            previousWeeklies
          };
        })
        .sort((x, y) => (poolOrder[x.pool] ?? 9) - (poolOrder[y.pool] ?? 9))
    }))
    .sort((a, b) => {
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      return b.lastAtMs - a.lastAtMs;
    });

  return {
    generatedAtMs: now,
    activeEmail: ledger.activeEmail || snapshots.find(a => a.active)?.email || accounts[0]?.email || '',
    addedPoints,
    ledgerPath,
    accounts
  };
}

export function formatSummaryText(report) {
  if (!report.accounts.length) {
    return '暂未检测到 agy-powertools 的配额采样记录（请确认已启用 agy-powertools 并进行过至少一次对话）。';
  }
  const lines = [];
  for (const acct of report.accounts) {
    const label = acct.alias ? `${acct.alias} (${acct.email})` : acct.email;
    const tag = acct.isActive ? ' [当前账号]' : '';
    const renew = acct.daysToRenew != null ? ` | 距续费 ${acct.daysToRenew} 天` : '';
    lines.push(`账号：${label}${tag}${renew}`);
    for (const p of acct.pools) {
      for (const item of [p.weekly, p.fiveHour]) {
        if (!item) continue;
        const win = item.window === 'weekly' ? '周限额' : '5小时';
        const status = item.isExpired ? '(已过期)' : '';
        const rem = (item.remainingFraction * 100).toFixed(1);
        const flags = [];
        if (item.hasSurgeAlert) flags.push('他人猛刷预警');
        const partial = item.unknownFraction + item.untrackedInitialFraction > 1e-12 ||
          item.cycleLocalRequests === null || item.cycleLocalTokens === null;
        const note = partial ? '仅含可归因部分' : '按本机记录估算';
        const flagsText = flags.length ? ` [${flags.join('，')}]` : '';
        const pct = value => item.snapshotOnly || !Number.isFinite(value) || (partial && value <= 1e-12)
          ? '—' : `${(value * 100).toFixed(1)}%`;
        lines.push(`  - ${p.poolLabel} ${win}${status}剩余 ${rem}%（${note}），本人消耗 ${pct(item.selfFraction)} / 并发他人 ${pct(item.concurrentSplitOther)} / 空窗他人 ${pct(item.idleOtherFraction)}${flagsText}`);
      }
    }
  }
  return lines.join('\n');
}
