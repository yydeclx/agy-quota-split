import { join } from 'node:path';
import { readJson } from './ledger-storage.mjs';
import { reconcileQuota } from './quota-breakdown.mjs';

export function readQuotaSnapshots(directory) {
  const data = readJson(join(directory, 'accounts.json'), { accounts: [] },
    value => value && typeof value === 'object' && Array.isArray(value.accounts));
  // Whitelist quota fields only. Never return/persist the source account object,
  // which can also contain account credentials owned by PowerTools.
  return data.accounts.flatMap(account => {
    if (!account || typeof account.email !== 'string' || !account.email.trim()) return [];
    const plan = account.tier?.id === 'g1-pro-tier' ? 'pro' :
      account.tier?.id === 'g1-ultra-tier' ? 'ultra' : null;
    return [{ email: account.email.trim().toLowerCase(), active: account.id === data.activeId, plan,
      sampledAtMs: Number.isFinite(account.syncedAtMs) ? account.syncedAtMs : 0,
      buckets: (Array.isArray(account.groups) ? account.groups : []).flatMap(group =>
        (Array.isArray(group?.buckets) ? group.buckets : []).flatMap(bucket => {
          if (!bucket || typeof bucket.bucketId !== 'string' || !Number.isFinite(bucket.remainingFraction) ||
              bucket.remainingFraction < 0 || bucket.remainingFraction > 1) return [];
          return [{ bucketId: bucket.bucketId, window: bucket.window,
            remainingFraction: bucket.remainingFraction,
            resetTimeMs: Number.isFinite(bucket.resetTimeMs) && bucket.resetTimeMs > 0 ? bucket.resetTimeMs : null }];
        })) }];
  });
}

export function mergeQuotaSnapshot(existing, bucket, account, now) {
  // Account synchronization can finish after a newer cycle was sampled while
  // still carrying a bucket from the previous cycle.
  if (existing && Number.isFinite(existing.resetTimeMs) && Number.isFinite(bucket.resetTimeMs) &&
      bucket.resetTimeMs < existing.resetTimeMs) return existing;
  const sameCycle = existing && existing.resetTimeMs === bucket.resetTimeMs;
  const referenceTime = sameCycle ? (existing.fractionAtMs ?? existing.lastAtMs)
    : Math.max(existing?.fractionAtMs || 0, existing?.lastAtMs || 0);
  if (existing && (!account.sampledAtMs || account.sampledAtMs < referenceTime)) return existing;
  if (sameCycle) return { ...reconcileQuota(existing, bucket.remainingFraction),
    quotaSource: 'account-snapshot', fractionAtMs: account.sampledAtMs,
    sampledAtMs: account.sampledAtMs };
  return { key: `${account.email}::${bucket.bucketId}::snapshot`, email: account.email,
    bucketId: bucket.bucketId, window: bucket.window, resetTimeMs: bucket.resetTimeMs,
    cycleStartMs: bucket.resetTimeMs ? bucket.resetTimeMs - (bucket.window === 'weekly' ? 604800000 : 18000000) : null,
    lastAtMs: account.sampledAtMs, fractionAtMs: account.sampledAtMs, sampledAtMs: account.sampledAtMs,
    firstObservedAtMs: null, sampleCount: 0, snapshotOnly: true, quotaSource: 'account-snapshot',
    isExpired: bucket.resetTimeMs !== null && bucket.resetTimeMs <= now,
    remainingFraction: bucket.remainingFraction, totalUsedFraction: 1 - bucket.remainingFraction,
    selfFraction: 0, otherFraction: 0, untrackedInitialFraction: 0, unknownFraction: 1 - bucket.remainingFraction,
    concurrentSplitOther: 0, idleOtherFraction: 0, estimatedSelfFraction: null, estimatedOtherFraction: null,
    attributionMode: 'raw-fallback', calibratedPoolUsd: null, selfConfidenceRange: null, selfTokenDetail: null,
    hasSurgeAlert: false, hasConcurrentSplit: false, cycleLocalRequests: null, cycleLocalTokens: null,
    cycleLocalCostUsd: null, trackedSelfRequests: 0, trackedSelfTokens: 0, trackedSelfCostUsd: 0, recentSegments: [] };
}
