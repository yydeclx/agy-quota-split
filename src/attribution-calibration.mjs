const MINUTE_MS = 60_000;
const MAX_SAMPLE_MS = 15 * MINUTE_MS;
const LAG_MS = 10 * MINUTE_MS;
const MIN_CALIBRATION_SAMPLES = 5;
const DEFAULT_WINDOW_RATIO = 4;

// ModelDial, 2026-12-12. Standard Neon-equivalent weekly pools, not dollars
// paid by a user. PowerTools cannot always distinguish Ultra 5x from 20x.
const WEEKLY_REFERENCES = { pro: [455.56 * 12 / 52], ultra: [547.5, 2190] };

function quantile(sorted, fraction) {
  const index = (sorted.length - 1) * fraction;
  const lower = Math.floor(index);
  const weight = index - lower;
  return sorted[lower] * (1 - weight) + sorted[Math.ceil(index)] * weight;
}

function alignedWindowRatio(cycles, target) {
  const weekly = new Map();
  const ratios = new Map();
  for (const cycle of cycles) {
    if (cycle.window !== 'weekly') continue;
    for (const step of cycle.steps) {
      if (!step.counterUncertain && step.dFrac > 1e-5) weekly.set(step.key, step.dFrac);
    }
  }
  for (const cycle of cycles) {
    if (cycle.window !== '5h' || (target && target !== cycle)) continue;
    for (const step of cycle.steps) {
      const fraction = weekly.get(step.key);
      if (step.counterUncertain || !fraction || step.dFrac <= 1e-4) continue;
      const ratio = step.dFrac / fraction;
      if (ratio >= 1.5 && ratio <= 12) ratios.set(step.key, ratio);
    }
  }
  if (ratios.size < 3) return null;
  const values = [...ratios.values()].sort((a, b) => a - b);
  const median = quantile(values, 0.5);
  return values.filter(n => Math.abs(n / median - 1) < 0.03).length >= Math.max(3, values.length / 2)
    ? median : null;
}

// Retain at most one observation for any time span, including partially
// overlapping 5h/weekly checkpoints. Prefer complete, short, direct observations.
function independent(rows) {
  const result = [];
  let end = -Infinity;
  for (const row of rows.sort((a, b) => a.end - b.end || b.start - a.start || a.scale - b.scale)) {
    if (row.start < end) continue;
    result.push(row);
    end = row.end;
  }
  return result;
}

function samplePools(cycles, windowRatio, source) {
  const singles = [], bursts = [];
  const add = (rows, start, end, cost, drop, scale) => {
    const implied = cost / drop * scale;
    if (Number.isFinite(implied) && implied >= 5 && implied <= 20_000) {
      rows.push({ start, end, implied, scale });
    }
  };
  for (const cycle of cycles) {
    const scale = cycle.window === '5h' ? windowRatio : 1;
    let burst = null;
    const flush = () => {
      if (burst?.cost >= 0.4 && burst.drop > 1e-5) {
        add(bursts, burst.start, burst.end, burst.cost, burst.drop, scale);
      }
      burst = null;
    };
    for (const step of cycle.steps) {
      const { prev, cur, dFrac, dCost, dReqs, counterUncertain, durationMs } = step;
      if (counterUncertain || step.provisional || (step.source || 'counters') !== source ||
          dFrac <= 0 || dReqs <= 0 || dCost <= 0 || durationMs <= 0 || durationMs > MAX_SAMPLE_MS) {
        flush();
        continue;
      }
      if (dCost >= 0.15 && dFrac > 1e-5) add(singles, prev.atMs, cur.atMs, dCost, dFrac, scale);
      if (burst && burst.end !== prev.atMs) flush();
      burst ||= { start: prev.atMs, end: prev.atMs, cost: 0, drop: 0 };
      burst.end = cur.atMs;
      burst.cost += dCost;
      burst.drop += dFrac;
      if (burst.end - burst.start >= MAX_SAMPLE_MS || burst.cost >= 2) flush();
    }
    flush();
  }
  return { singles: independent(singles), bursts: independent(bursts) };
}

// A simultaneous debit lowers cost/drop. Reservation delays can also raise
// it. Look for the same conversion rate across independent observations,
// instead of assuming a fixed fraction of all intervals is free of sharing.
function repeatedRate(rows, references) {
  const sorted = rows.map(x => x.implied).filter(x => !references ||
    references.some(ref => x >= ref * 0.72 && x <= ref * 1.35)).sort((a, b) => a - b);
  let best = 0, offset = 0;
  for (let i = 0, j = 0; i < sorted.length; i++) {
    while (sorted[j] <= sorted[i] * 1.004) j++;
    if (j - i >= best) {
      best = j - i;
      offset = i;
    }
  }
  if (best < MIN_CALIBRATION_SAMPLES) return null;
  const group = sorted.slice(offset, offset + best);
  return { mid: quantile(group, 0.5), samples: best };
}

export function calibratePoolCapacity(cycles, plan = null) {
  const windowRatio = alignedWindowRatio(cycles) ?? DEFAULT_WINDOW_RATIO;
  const references = WEEKLY_REFERENCES[plan];
  const events = samplePools(cycles, windowRatio, 'events');
  const useEvents = Math.max(events.singles.length, events.bursts.length) >= MIN_CALIBRATION_SAMPLES;
  const { singles, bursts } = useEvents ? events : samplePools(cycles, windowRatio, 'counters');
  // Never pool counter-only dollar deltas and weighted request costs.
  const candidates = bursts.length >= MIN_CALIBRATION_SAMPLES ? bursts : singles;
  if (candidates.length < MIN_CALIBRATION_SAMPLES) {
    if (references?.length !== 1 || !events.singles.length) return null;
    const mid = references[0];
    return { mid, low: mid * 0.75, high: mid * 1.25, samples: 0, windowRatio, source: 'reference' };
  }
  const source = useEvents ? 'events' : 'counters';
  const bounds = useEvents ? references : null;
  // A new stable plateau can replace an older one after a plan change.
  const plateau = repeatedRate(singles.slice(-96), bounds) || repeatedRate(bursts.slice(-48), bounds) ||
    repeatedRate(singles, bounds) || repeatedRate(bursts, bounds);
  if (plateau) {
    const { mid, samples } = plateau;
    return { mid, low: mid * 0.95, high: mid * 1.05, samples, windowRatio, source, stable: true };
  }
  const sorted = candidates.map(x => x.implied).sort((a, b) => a - b);
  const trimmed = sorted.filter(n => n <= quantile(sorted, 0.75) * 2.5);
  if (trimmed.length < MIN_CALIBRATION_SAMPLES) return null;
  let mid = quantile(trimmed, 0.78);
  if (bounds) {
    const reference = bounds.find(ref => mid >= ref * 0.72 && mid <= ref * 1.35);
    if (!reference && bounds.length > 1) return null;
    mid = reference || bounds[0];
  }
  return { mid, low: Math.min(mid * 0.9, quantile(trimmed, 0.65)),
    high: Math.max(mid * 1.1, quantile(trimmed, 0.88)), samples: trimmed.length, windowRatio, source };
}

export function poolCapacityForWindow(weekly, window, cycles, target) {
  if (!weekly || window !== '5h') return weekly;
  const { mid, low, high } = weekly;
  const ratio = (cycles && target && alignedWindowRatio(cycles, target)) || weekly.windowRatio;
  return { ...weekly, windowRatio: ratio, mid: mid / ratio, low: low / ratio, high: high / ratio };
}

// A compacted weekly reading can cover many 5h readings, including an
// overnight break. Only independently matched 5h costs can support moving
// money across that break. The evidence is a ceiling, never a second debit.
export function pairedEvidence(cycles, capacity) {
  if (!capacity?.stable || capacity.source !== 'events') return null;
  const receipts = [];
  for (const cycle of cycles) {
    if (cycle.window !== '5h') continue;
    const short = poolCapacityForWindow(capacity, '5h', cycles, cycle);
    const steps = [cycle.opening, ...cycle.steps].filter(Boolean).map(step => ({
      ...step, openingBalance: step === cycle.opening, counterUncertain: step.counterUncertain || step.provisional ||
        (step.dReqs > 0 && step.source !== 'events')
    }));
    const paid = allocateDebits(steps, short.mid, true, null, '5h');
    for (const [i, step] of steps.entries()) {
      const idle = i > 0 && i < steps.length - 1 ? paid[i].idle / short.windowRatio : 0;
      if (paid[i].self <= 0 && !idle) continue;
      receipts.push({ start: step.prev.atMs, end: step.cur.atMs,
        cost: Math.min(step.dCost, paid[i].self * short.mid), idle, scale: short.windowRatio });
    }
  }
  const evidence = new Map();
  const paid = independent(receipts);
  for (const cycle of cycles) {
    if (cycle.window !== 'weekly') continue;
    let i = 0;
    for (const step of cycle.steps) {
      while (i < paid.length && paid[i].start < step.prev.atMs) i++;
      let cost = 0, idle = 0;
      while (i < paid.length && paid[i].end <= step.cur.atMs) {
        cost += paid[i].cost;
        idle += paid[i++].idle;
      }
      if ((cost || idle) && cost <= step.dCost + 1e-6) evidence.set(step.key, { cost, idle });
    }
  }
  return evidence;
}

// During a local run a reservation can be returned after several correctly
// billed requests. Cancel recent overcharges before touching verified costs.
// For an unrelated credit keep the nearest-debit rule (including the opening).
function netDrops(steps, capacity, reconcileEvents) {
  const drops = steps.map(step => Math.max(0, step.dFrac));
  const outstanding = [];
  for (const [i, step] of steps.entries()) {
    if (drops[i] > 0) outstanding.push(i);
    if (step.dFrac >= 0) continue;
    let refund = -step.dFrac;
    if (reconcileEvents && !step.counterUncertain) {
      for (let j = i - 1; j >= 0 && refund > 0; j--) {
        const previous = steps[j];
        if (previous.counterUncertain || previous.source !== 'events' || previous.openingBalance ||
            previous.dReqs <= 0 || previous.durationMs > MAX_SAMPLE_MS ||
            step.cur.atMs - previous.cur.atMs > 2 * MAX_SAMPLE_MS) break;
        const surplus = Math.max(0, drops[j] - previous.dCost / capacity);
        const credit = Math.min(surplus, refund);
        drops[j] -= credit;
        refund -= credit;
      }
    }
    while (outstanding.length && refund > 0) {
      const j = outstanding.at(-1);
      const credit = Math.min(drops[j], refund);
      drops[j] -= credit;
      refund -= credit;
      if (!drops[j]) outstanding.pop();
    }
  }
  return drops;
}

function settle(source, debit, limit = Infinity) {
  const matched = Math.min(debit.extra, source.unused, limit);
  // Attach usage to the originating requests, not an empty interval later.
  source.self += matched;
  source.carried += matched;
  debit.extra -= matched;
  source.unused -= matched;
}

// Compaction can remove the intermediate readings between a reservation
// and its settlement. Only join the two when the whole short window agrees
// with independently calibrated costs, and every interval has local events.
function reconcileShortWindow(rows, capacity) {
  const active = rows.filter(({ step, unknown }, i) => i || unknown || step.dReqs || step.dFrac);
  if (active.length < MIN_CALIBRATION_SAMPLES || active.some(row =>
    row.unknown || !row.active || row.balance || row.step.source !== 'events' ||
    row.step.provisional || row.step.dFrac <= 0)) return;
  const cost = active.reduce((sum, row) => sum + row.step.dCost / capacity, 0);
  const paid = active.reduce((sum, row) => sum + row.step.dFrac, 0);
  if (Math.abs(paid - cost) > Math.min(0.0005, cost * 0.005)) return;
  const debt = active.filter(row => row.extra > 0);
  let next = 0;
  for (const source of active) {
    while (source.unused > 0 && next < debt.length) {
      settle(source, debt[next]);
      if (!debt[next].extra) next++;
    }
  }
}

// Match a finite local cost budget to actual net debits. Never move a debit
// across a counter reset, a missing interval, an account or a quota cycle.
export function allocateDebits(steps, capacity, reconcileEvents = false, evidence = null, window = 'weekly') {
  const drops = netDrops(steps, capacity, reconcileEvents);
  const rows = steps.map((step, i) => {
    const active = step.dReqs > 0;
    const unknown = step.counterUncertain || (active && !(step.dCost > 0));
    const budget = unknown || !active ? 0 : step.dCost / capacity;
    const self = Math.min(drops[i], budget);
    const balance = step.openingBalance ? drops[i] - self : 0;
    const extra = drops[i] - self - balance;
    // Short-window observations sometimes cover a genuine idle gap within a
    // much longer weekly interval. Require enough weekly residual to back it.
    const idle = active && !unknown ? evidence?.get(step.key)?.idle || 0 : 0;
    const reservedIdle = idle <= extra + 1e-7 ? Math.min(idle, extra) : 0;
    return { step, active, unknown, self, balance, carried: 0, reservedIdle, extra: extra - reservedIdle, unused: budget - self };
  });

  // A checkpoint may be minutes or hours after the request. Bound transfers
  // by actual completion times even for spans just below the compaction limit.
  function transferable(source, debit, radius) {
    if (!source.unused) return 0;
    const at = debit.step.cur.atMs;
    if (!source.step.costBetween) return source.step.durationMs > MAX_SAMPLE_MS ? 0 : source.unused;
    if (source.step.prev.atMs >= at - radius && source.step.cur.atMs <= at + radius) return source.unused;
    const eligible = source.step.costBetween(at - radius, at + radius) / capacity;
    return Math.max(0, eligible - source.carried);
  }

  // Prefer direct matches. A late charge from a recent active interval can
  // appear after local activity stopped. Only its actual cost can cross into
  // that interval; the remaining drop is idle, never concurrent.
  for (let i = 0; i < rows.length; i++) {
    const dest = rows[i];
    if (dest.unknown || dest.extra <= 0 || (!dest.active && dest.step.durationMs > LAG_MS)) continue;
    for (let j = i - 1; j >= 0 && dest.extra > 0; j--) {
      const source = rows[j];
      if (source.unknown || dest.step.cur.atMs - source.step.cur.atMs > LAG_MS || (dest.active && !source.active)) break;
      settle(source, dest, transferable(source, dest, LAG_MS));
    }
    if (!dest.active) continue;
    // A reservation can precede the recorded completion. Only look ahead
    // through uninterrupted local work. Long compressed spans require actual
    // request timestamps proving that activity continued across the boundary.
    for (let j = i + 1; j < rows.length && dest.extra > 0; j++) {
      const source = rows[j];
      if (source.unknown || !source.active) break;
      const elapsed = source.step.cur.atMs - dest.step.cur.atMs;
      if (elapsed > LAG_MS && !(j === i + 1 && source.step.continuous)) break;
      settle(source, dest, transferable(source, dest, LAG_MS));
    }
  }

  if (reconcileEvents) {
    // Reservation and settlement may be separated by many compacted readings.
    // When *every* interval in a run has matching billed events, the integral
    // of the local costs is more reliable than a sum of per-step minima.
    // Reconcile only against excess in the same observed active run. Prefer
    // nearby excess and retain the original request timestamps and counts.
    function reconcileRun(start, end, paired) {
      const earlier = [];
      let next = start;
      for (let i = start; i < end; i++) {
        const source = rows[i];
        if (source.extra > 0) earlier.push(source);
        next = Math.max(next, i + 1);
        const supported = paired ? (evidence.get(source.step.key)?.cost || 0) / capacity : Infinity;
        while (source.unused > 0 && supported > source.self + 1e-12) {
          while (next < end && !rows[next].extra) next++;
          const left = earlier.at(-1);
          const right = next < end && rows[next];
          if (!left && !right) break;
          const useEarlier = left && (!right || source.step.cur.atMs - left.step.cur.atMs <= right.step.cur.atMs - source.step.cur.atMs);
          const debit = useEarlier ? left : right;
          const radius = paired ? 5 * 60 * MINUTE_MS : 2 * MAX_SAMPLE_MS;
          if (Math.abs(source.step.cur.atMs - debit.step.cur.atMs) > radius) break;
          const limit = Math.min(transferable(source, debit, radius), supported - source.self);
          if (limit <= 1e-12) break;
          settle(source, debit, limit);
          if (useEarlier) {
            if (!left.extra) earlier.pop();
          }
        }
      }
    }
    for (const paired of evidence ? [false, true] : [false]) {
      let start = 0;
      for (let end = 0; end <= rows.length; end++) {
        const row = rows[end];
        if (row && row.active && !row.unknown && !row.step.provisional &&
            row.step.source === 'events' && row.step.dFrac > 0 &&
            (paired || row.step.durationMs <= MAX_SAMPLE_MS || row.step.continuous)) continue;
        reconcileRun(start, end, paired);
        start = end + 1;
      }
    }
    if (window === '5h') reconcileShortWindow(rows, capacity);
  }

  return rows.map(({ active, unknown, self, extra, step, reservedIdle, balance }, i) => {
    if (unknown) return { self: 0, concurrent: 0, idle: 0, unknown: drops[i] };
    // Suppress numerical noise from float quota readings without hiding a
    // sizeable concurrent drop just because the local request was large.
    if (active && extra <= Math.max(1e-7, Math.min(1e-5, self * 0.003))) {
      self += extra;
      extra = 0;
    }
    const pending = step.deferIdle && !active;
    return { self, concurrent: active ? extra : 0, idle: active || pending ? reservedIdle : extra,
      unknown: balance + (pending ? extra : 0) };
  });
}
