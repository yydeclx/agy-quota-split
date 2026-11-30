import { statSync } from 'node:fs';
import { readJson, readLedger, withLedgerLock, writeJsonAtomic } from './ledger-storage.mjs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { reconcileQuota } from './quota-breakdown.mjs';
import { readQuotaSnapshots, mergeQuotaSnapshot } from './quota-snapshots.mjs';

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
    observedRequests: Number.isFinite(observedRequests) && observedRequests >= 0 ? observedRequests : null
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
      prev.observedCost === pt.observedCost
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

  return withLedgerLock(ledgerPath, () => {
    const rawSamples = readJson(samplesPath, [], Array.isArray);
    const rawTimeline = readJson(timelinePath, [], Array.isArray);
    const ledger = readLedger(ledgerPath);
    ledger.accountMeta = normalizeAccountMeta(ledger.accountMeta, ledger.aliases);

    let addedPoints = 0;
    let touchedCycles = 0;

    if (Array.isArray(rawSamples)) {
      for (const entry of rawSamples) {
        if (!entry || typeof entry.id !== 'string' || !Number.isFinite(entry.resetTimeMs) || entry.resetTimeMs <= 0) continue;
        const { email, bucketId } = parseEntryId(entry.id);
        const resetTimeMs = Number(entry.resetTimeMs);
        const cycleKey = `${email}::${bucketId}::${resetTimeMs}`;
        const incoming = Array.isArray(entry.checkpoints) ? entry.checkpoints : [];
        if (!incoming.length) continue;

        const existing = ledger.cycles[cycleKey];
        const beforeLen = existing?.points?.length || 0;
        const merged = mergePoints(existing?.points || [], incoming);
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
          points: merged
        };

        if (merged.length > beforeLen) {
          addedPoints += merged.length - beforeLen;
        }
        touchedCycles++;
      }
    }

    // Prune cycles older than retention window (35 days)
    const cutoffMs = now - RETENTION_MS;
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

function analyzeCycle(cycle, now) {
  const pts = Array.isArray(cycle?.points) ? cycle.points.map(sanitizePoint).filter(Boolean) : [];
  if (!pts.length) return null;

  const first = pts[0];
  const last = pts[pts.length - 1];
  const remainingFraction = last.fraction;
  const totalUsedFraction = Math.max(0, 1 - remainingFraction);
  const windowDurationMs = cycle.window === 'weekly' ? SEVEN_DAYS_MS : FIVE_HOURS_MS;
  const isExpired = Number(cycle.resetTimeMs) <= now;

  // Pass 1: Collect raw step deltas and calibrate baseline cost-per-fraction from clean self steps
  const steps = [];
  const cleanRates = [];
  for (let i = 1; i < pts.length; i++) {
    const prev = pts[i - 1];
    const cur = pts[i];
    const dFrac = prev.fraction - cur.fraction;
    const dReqs = cur.observedRequests - prev.observedRequests;
    const dTok = Math.max(0, cur.observedTokens - prev.observedTokens);
    const dCost = Math.max(0, cur.observedCost - prev.observedCost);
    if (dFrac <= 0) continue;
    const counterUncertain = ![prev.observedRequests, cur.observedRequests, prev.observedTokens, cur.observedTokens, prev.observedCost, cur.observedCost].every(Number.isFinite) || dReqs < 0 || cur.observedTokens < prev.observedTokens || cur.observedCost < prev.observedCost || (dReqs === 0 && (dTok > 0 || dCost > 0));
    steps.push({ prev, cur, dFrac, dReqs, dTok, dCost, counterUncertain });
    if (!counterUncertain && dReqs > 0 && dCost > 0.01 && dFrac >= 0.0005 && dFrac < 0.05) {
      cleanRates.push(dCost / dFrac);
    }
  }

  const baselineUsdPerFrac = cleanRates.length >= 3 ? median(cleanRates) : null;

  // Pass 2: Attribute steps with concurrent-usage anomaly correction + surge flagging
  let trackedSelfFraction = 0;
  let trackedOtherFraction = 0;
  let unknownFraction = 0;
  let concurrentSplitOther = 0;
  let trackedSelfTokens = 0;
  let trackedSelfRequests = 0;
  let trackedSelfCost = 0;
  let hasSurgeAlert = false;
  let hasConcurrentSplit = false;
  const rawSegments = [];

  for (const st of steps) {
    const { prev, cur, dFrac, dReqs, dTok, dCost, counterUncertain } = st;
    if (counterUncertain) {
      unknownFraction += dFrac;
      rawSegments.push({ kind: 'unknown', startMs: prev.atMs, endMs: cur.atMs, deltaFraction: dFrac, requests: null, tokens: null, costUsd: null, concurrent: false, surge: false });
    } else if (dReqs === 0) {
      trackedOtherFraction += dFrac;
      rawSegments.push({
        kind: 'other',
        startMs: prev.atMs,
        endMs: cur.atMs,
        deltaFraction: dFrac,
        requests: 0,
        tokens: 0,
        costUsd: 0,
        concurrent: false,
        surge: false
      });
    } else {
      // Detect concurrent teammate heavy drain during a small self step:
      // If drop >= 4% AND calibrated self cost explains < 40% of the drop, split out excess as concurrent other.
      let selfPart = dFrac;
      let otherPart = 0;
      let isConcurrent = false;
      if (baselineUsdPerFrac != null && baselineUsdPerFrac > 0 && dFrac >= 0.04 && dCost > 0) {
        const expectedSelfFrac = dCost / baselineUsdPerFrac;
        if (expectedSelfFrac < dFrac * 0.4) {
          selfPart = Math.max(0.0005, Math.min(dFrac, expectedSelfFrac));
          otherPart = Math.max(0, dFrac - selfPart);
          isConcurrent = true;
          hasConcurrentSplit = true;
        }
      }

      trackedSelfFraction += selfPart;
      trackedOtherFraction += otherPart;
      concurrentSplitOther += otherPart;
      trackedSelfTokens += dTok;
      trackedSelfRequests += dReqs;
      trackedSelfCost += dCost;

      rawSegments.push({
        kind: 'self',
        startMs: prev.atMs,
        endMs: cur.atMs,
        deltaFraction: selfPart,
        otherSplitFraction: otherPart,
        requests: dReqs,
        tokens: dTok,
        costUsd: dCost,
        concurrent: isConcurrent,
        surge: false
      });
    }
  }

  // Merge consecutive segments of the same kind when close in time (<= 30 min gap)
  const mergedSegments = [];
  for (const seg of rawSegments) {
    const prev = mergedSegments[mergedSegments.length - 1];
    if (prev && prev.kind === seg.kind && seg.startMs - prev.endMs <= 30 * 60 * 1000 && prev.concurrent === seg.concurrent) {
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

  // Reconcile against actual net drop (first.fraction - last.fraction) so server-side
  // reservation micro-bounces (+0.5% ~ +0.8%) never cause double-counted self/other totals.
  const netTrackedDrop = Math.max(0, first.fraction - last.fraction);
  const rawTrackedSum = trackedSelfFraction + trackedOtherFraction + unknownFraction;
  let bounceScale = 1;
  if (rawTrackedSum > 0 && netTrackedDrop < rawTrackedSum) {
    bounceScale = netTrackedDrop / rawTrackedSum;
    trackedSelfFraction *= bounceScale;
    trackedOtherFraction *= bounceScale;
    unknownFraction *= bounceScale;
    concurrentSplitOther *= bounceScale;
    for (const seg of mergedSegments) {
      seg.deltaFraction *= bounceScale;
      if (seg.otherSplitFraction) seg.otherSplitFraction *= bounceScale;
    }
  }

  // Flag high-drain ("猛刷") alerts on merged other-only segments:
  // Either >= 15% single idle drop, or >= 8% drop at a burn rate >= 15%/hour.
  for (const seg of mergedSegments) {
    if (seg.kind === 'other') {
      const durationHours = Math.max(0.05, (seg.endMs - seg.startMs) / 3_600_000);
      const ratePerHour = seg.deltaFraction / durationHours;
      if (seg.deltaFraction >= 0.15 || (seg.deltaFraction >= 0.08 && ratePerHour >= 0.15)) {
        seg.surge = true;
        hasSurgeAlert = true;
      }
    }
  }

  // Initial drop before our first checkpoint in this cycle
  const cycleStartMs = cycle.resetTimeMs - windowDurationMs;
  const rawInitialDrop = Math.max(0, 1 - first.fraction);
  const initialDrop = Math.min(totalUsedFraction, rawInitialDrop);
  let preOtherFraction = 0;
  let untrackedInitialFraction = 0;
  let estimatedPreSelfFraction = null;

  if (initialDrop > 0) {
    if (![first.observedRequests, first.observedTokens, first.observedCost].every(Number.isFinite)) {
      unknownFraction += initialDrop;
    } else if (first.observedRequests === 0 && first.observedTokens === 0 && first.observedCost === 0) {
      preOtherFraction = initialDrop;
    } else if (
      first.observedRequests > 0 &&
      first.atMs - cycleStartMs >= -60_000 &&
      first.atMs - cycleStartMs <= 15 * 60 * 1000 &&
      rawInitialDrop < 0.08
    ) {
      // agy-powertools only writes the first checkpoint after fraction drops below 1.0.
      // When the first sample arrives within 15 minutes of a fresh cycle start with local requests,
      // attribute that small opening drop to local activity (an estimate, not
      // proof that other users were absent).
      trackedSelfFraction += initialDrop;
      trackedSelfRequests += first.observedRequests;
      trackedSelfTokens += first.observedTokens;
      trackedSelfCost += first.observedCost;
      mergedSegments.unshift({
        kind: 'self',
        startMs: Math.max(cycleStartMs, first.atMs - 5 * 60 * 1000),
        endMs: first.atMs,
        deltaFraction: initialDrop,
        otherSplitFraction: 0,
        requests: first.observedRequests,
        tokens: first.observedTokens,
        costUsd: first.observedCost,
        concurrent: false,
        surge: false
      });
    } else {
      untrackedInitialFraction = initialDrop;
      // Prefer overall net self rate so estimates stay consistent with bounce-corrected selfFraction
      const netUsdPerFrac =
        trackedSelfFraction >= 0.003 && trackedSelfCost > 0
          ? trackedSelfCost / trackedSelfFraction
          : (baselineUsdPerFrac != null && bounceScale > 0 ? baselineUsdPerFrac / bounceScale : null);
      if (netUsdPerFrac != null && netUsdPerFrac > 0 && first.observedCost > 0) {
        estimatedPreSelfFraction = Math.min(initialDrop, first.observedCost / netUsdPerFrac);
      }
    }
  }

  const totalOtherConfirmed = trackedOtherFraction + preOtherFraction;
  const totalSelfConfirmed = trackedSelfFraction;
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
    cycleStartMs: cycle.resetTimeMs - windowDurationMs,
    lastAtMs: cycle.lastAtMs,
    fractionAtMs: cycle.fractionAtMs || last.atMs,
    sampledAtMs: cycle.lastAtMs,
    quotaSource: 'samples',
    firstObservedAtMs: first.atMs,
    isExpired,
    sampleCount: pts.length,
    remainingFraction,
    totalUsedFraction,
    selfFraction: totalSelfConfirmed,
    otherFraction: totalOtherConfirmed,
    concurrentSplitOther,
    untrackedInitialFraction,
    unknownFraction,
    estimatedSelfFraction: estimatedSelfTotalFraction,
    estimatedOtherFraction: estimatedOtherTotalFraction,
    hasSurgeAlert,
    hasConcurrentSplit,
    cycleLocalRequests: last.observedRequests,
    cycleLocalTokens: last.observedTokens,
    cycleLocalCostUsd: last.observedCost,
    trackedSelfRequests,
    trackedSelfTokens,
    trackedSelfCostUsd: trackedSelfCost,
    recentSegments: mergedSegments
  });
  analyzed.recentSegments = analyzed.recentSegments.slice(-8).reverse();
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
  const { ledger, ledgerPath, addedPoints } = syncLedger({ powertoolsDir, ledgerDir, now });
  const filterNorm = normalizeEmail(emailFilter);
  const metaMap = normalizeAccountMeta(ledger.accountMeta, ledger.aliases);

  const byEmail = new Map();
  for (const cycle of Object.values(ledger.cycles || {})) {
    if (!cycle || !cycle.email) continue;
    if (filterNorm && cycle.email !== filterNorm) continue;
    const analyzed = analyzeCycle(cycle, now);
    if (!analyzed) continue;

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
        const selfPct = (item.selfFraction * 100).toFixed(1);
        const otherPct = (item.otherFraction * 100).toFixed(1);
        const flags = [];
        if (item.unknownFraction > MIN_FRAC_EPS) flags.push(`计数回退或不一致，归因未知 ${(item.unknownFraction * 100).toFixed(1)}%`);
        if (item.hasSurgeAlert) flags.push('他人猛刷预警');
        if (item.hasConcurrentSplit) flags.push('已修正并发串扰');
        const flagStr = flags.length ? ` [${flags.join('，')}]` : '';
        lines.push(`  - ${p.poolLabel} ${win}${status}：剩余 ${rem}%，已追踪本人 -${selfPct}% / 他人 -${otherPct}%${flagStr}`);
      }
    }
  }
  return lines.join('\n');
}
