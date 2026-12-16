const nonnegative = value => Number.isFinite(value) ? Math.max(0, value) : 0;

// Shared by data reconciliation and every progress bar. Widths describe usage,
// not remaining quota; unknown usage must not silently become self/other usage.
export function quotaBreakdown(item) {
  if (!Number.isFinite(item?.remainingFraction)) return null;
  const remaining = Math.max(0, Math.min(1, item.remainingFraction));
  const used = 1 - remaining;
  let self = nonnegative(item.selfFraction);
  let other = nonnegative(item.otherFraction);
  let initial = nonnegative(item.untrackedInitialFraction);
  let unknown = nonnegative(item.unknownFraction);
  const sum = self + other + initial + unknown;
  const scale = sum > used && sum > 0 ? used / sum : 1;
  self *= scale; other *= scale; initial *= scale; unknown *= scale;
  const residual = used - self - other - initial - unknown;
  if (residual > 1e-12) unknown += residual;
  return { remaining, used, self, other, initial, unknown, untracked: initial + unknown, scale };
}

export function reconcileQuota(item, remainingFraction = item.remainingFraction) {
  const parts = quotaBreakdown({ ...item, remainingFraction });
  if (!parts) return item;
  const concurrent = Math.min(parts.other, nonnegative(item.concurrentSplitOther) * parts.scale);
  const confidence = item.selfConfidenceRange;
  const result = { ...item, remainingFraction: parts.remaining, totalUsedFraction: parts.used,
    selfFraction: parts.self, otherFraction: parts.other, untrackedInitialFraction: parts.initial,
    unknownFraction: parts.unknown, concurrentSplitOther: concurrent, idleOtherFraction: parts.other - concurrent,
    selfConfidenceRange: confidence ? {
      lowFraction: Math.min(parts.self, nonnegative(confidence.lowFraction) * parts.scale),
      midFraction: parts.self,
      highFraction: Math.max(parts.self, Math.min(parts.self + concurrent, nonnegative(confidence.highFraction) * parts.scale))
    } : null,
    recentSegments: (item.recentSegments || []).map(seg => ({ ...seg,
      deltaFraction: seg.deltaFraction * parts.scale,
      otherSplitFraction: nonnegative(seg.otherSplitFraction) * parts.scale,
      surge: false })) };
  for (const seg of result.recentSegments) {
    const hours = Math.max(0.05, (seg.endMs - seg.startMs) / 3600000);
    seg.surge = seg.kind === 'other' && (seg.deltaFraction >= 0.15 || (seg.deltaFraction >= 0.08 && seg.deltaFraction / hours >= 0.15));
  }
  result.hasSurgeAlert = result.recentSegments.some(seg => seg.surge) || (parts.scale === 1 && !!item.hasSurgeAlert);
  result.hasConcurrentSplit = result.concurrentSplitOther > 1e-12;
  if (parts.unknown > 1e-5) {
    result.estimatedSelfFraction = null; result.estimatedOtherFraction = null;
  } else if (Number.isFinite(item.estimatedSelfFraction)) {
    result.estimatedSelfFraction = Math.min(parts.used, nonnegative(item.estimatedSelfFraction) * parts.scale);
    result.estimatedOtherFraction = Math.max(0, parts.used - result.estimatedSelfFraction);
  }
  return result;
}
