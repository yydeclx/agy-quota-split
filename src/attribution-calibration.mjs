const MINUTE_MS = 60_000;
const MAX_SAMPLE_MS = 15 * MINUTE_MS;
const LAG_MS = 10 * MINUTE_MS;
const SHORT_WINDOW_MS = 5 * 60 * MINUTE_MS;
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
      if (!step.counterUncertain && !step.provisional && step.dFrac > 1e-5) weekly.set(step.key, step.dFrac);
    }
  }
  for (const cycle of cycles) {
    if (cycle.window !== '5h' || (target && target !== cycle)) continue;
    for (const step of cycle.steps) {
      const fraction = weekly.get(step.key);
      if (step.counterUncertain || step.provisional || !fraction || step.dFrac <= 1e-4) continue;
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

// A weekly checkpoint can span a break and many shorter readings. Keep the
// actual time bounds: a matching request may have finished hours before the
// weekly checkpoint. An incompletely paid receipt only proves the portion
// that could not have been spent outside the requested time range.
function confirmedCost(parts, from, to) {
  let total = 0;
  for (const { receipt, start, end } of parts) {
    if (!receipt.cost || end < from || start >= to) continue;
    const lower = Math.max(start + 1, from), upper = Math.min(end, to);
    if (lower <= receipt.start + 1 && upper >= receipt.end) total += receipt.cost;
    else if (receipt.costBetween) {
      const inside = receipt.costBetween(lower, upper);
      total += Math.max(0, receipt.cost - Math.max(0, receipt.budget - inside));
    }
  }
  return total;
}

// Short-window receipts are evidence about existing weekly charges, never
// additional debits. Do not let overlapping windows vouch for a request twice.
export function pairedEvidence(cycles, capacity) {
  // The default conversion is useful for a standalone estimate, but cannot
  // corroborate a transfer. Require repeated aligned readings for this pool.
  if (!capacity?.stable || capacity.source !== 'events' || alignedWindowRatio(cycles) === null) return null;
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
      if (step.counterUncertain || step.durationMs <= 0) continue;
      const interior = i > 0 && i < steps.length - 1 && !steps[i + 1].counterUncertain;
      const idle = interior ? paid[i].idle / short.windowRatio : 0;
      if (!step.dReqs && !idle) continue;
      receipts.push({ start: step.prev.atMs, end: step.cur.atMs,
        cost: Math.min(step.dCost, paid[i].self * short.mid), idle, scale: short.windowRatio,
        charged: Math.max(step.dFrac, paid[i].self + paid[i].idle + paid[i].concurrent) / short.windowRatio,
        concurrent: paid[i].concurrent / short.windowRatio, requests: step.dReqs,
        budget: step.dCost, costBetween: step.costBetween, openingBalance: paid[i].unknown > 0 });
    }
  }
  const evidence = new Map();
  const paid = independent(receipts);
  for (const cycle of cycles) {
    if (cycle.window !== 'weekly') continue;
    let i = 0;
    for (const step of cycle.steps) {
      if (step.counterUncertain || step.provisional) continue;
      const from = step.prev.atMs, to = step.cur.atMs;
      while (i < paid.length && paid[i].end <= from) i++;
      let idle = 0, concurrent = 0, requests = 0, coveredUntil = from, charged = 0, clipped = false;
      const parts = [];
      for (let j = i; j < paid.length && paid[j].start < to; j++) {
        const receipt = paid[j];
        const start = Math.max(receipt.start, from), end = Math.min(receipt.end, to);
        parts.push({ receipt, start, end });
        // When a 5h reading straddles a weekly checkpoint, only its local
        // completions have timestamps. Do not prorate other users by duration.
        charged += receipt.charged;
        if (start === coveredUntil && !receipt.openingBalance) coveredUntil = end;
        if (start !== receipt.start || end !== receipt.end) { clipped = true; continue; }
        if (receipt.openingBalance) continue;
        idle += receipt.idle;
        concurrent += receipt.concurrent;
        requests += receipt.requests;
      }
      const cost = confirmedCost(parts, from + 1, to);
      if (!parts.length || cost > step.dCost + 1e-6 || requests > step.dReqs) continue;
      // A partial match can support its own requests, but missing 5h readings
      // cannot establish that a weekly surplus is free for redistribution.
      const complete = coveredUntil === to && !clipped && requests === step.dReqs;
      // If every instant is covered but the boundaries differ, only a
      // weekly debit larger than ALL overlapping charges proves a surplus.
      const floor = complete ? 0 : (coveredUntil === to && clipped ? charged : Infinity);
      evidence.set(step.key, { cost, idle, concurrent, complete, parts, floor });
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
  debit.extra -= matched;
  source.unused -= matched;
  return matched;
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
    const proof = !unknown && !step.provisional && reconcileEvents && window === 'weekly'
      ? evidence?.get(step.key) : null;
    // A compacted reading may include both genuine idle charges and
    // simultaneous use. Preserve the matched local cost first, then protect
    // these charges before assigning any remaining debit by token cost.
    // Even with a clipped last receipt, earlier complete receipts stand.
    const local = proof ? Math.min(budget, proof.cost / capacity) : budget;
    const available = Math.max(0, drops[i] - local);
    const reservedIdle = Math.min(proof?.idle || 0, available);
    const reservedConcurrent = Math.min(proof?.concurrent || 0, available - reservedIdle);
    const usable = Math.max(0, drops[i] - reservedIdle - reservedConcurrent);
    const self = Math.min(usable, budget);
    const balance = step.openingBalance ? usable - self : 0;
    const extra = usable - self - balance;
    const held = Number.isFinite(proof?.floor) ? Math.max(0, proof.floor - (drops[i] - extra)) : 0;
    return { step, active, unknown, self, balance, claims: [], proof, reservedIdle, reservedConcurrent,
      extra, held, unused: budget - self };
  });

  // Every pass honors the same overlapping 5h charges. Only the extended
  // pass requires affirmative evidence that a weekly surplus is available.
  function transferable(row, paired) {
    if (paired && !Number.isFinite(row.proof?.floor)) return 0;
    return Math.max(0, row.extra - row.held);
  }

  // A checkpoint may be minutes or hours after the request. Bound transfers
  // by actual completion times even for spans just below the compaction limit.
  function match(source, debit, radius, paired = false) {
    const available = transferable(debit, paired);
    if (!source.unused || available <= 1e-12) return;
    const at = debit.step.cur.atMs;
    const from = at - radius, to = at + radius;
    const supported = paired ? (source.proof?.cost || 0) / capacity - source.self : source.unused;
    if (supported <= 1e-12) return;
    if (!source.step.costBetween && !paired) {
      if (source.step.durationMs <= MAX_SAMPLE_MS) settle(source, debit, available);
      return;
    }
    // Opposite ends of a compacted interval can contain independent work.
    // Subtract only claims overlapping this range, at most the cost in the
    // intersection. The overall unpaid budget still caps every transfer.
    const cost = paired ? (lo, hi) => confirmedCost(source.proof.parts, lo, hi) : source.step.costBetween;
    let eligible = cost(from, to) / capacity;
    for (const claim of source.claims) {
      const lo = Math.max(from, claim.from), hi = Math.min(to, claim.to);
      if (lo <= hi) eligible -= Math.min(claim.amount, (source.step.costBetween || cost)(lo, hi) / capacity);
    }
    if (eligible <= 1e-12) return;
    const amount = settle(source, debit, Math.min(eligible, supported, available));
    source.claims.push({ from, to, amount });
  }

  // Prefer direct matches. A late charge from a recent active interval can
  // appear after local activity stopped. Only its actual cost can cross into
  // that interval; the remaining drop is idle, never concurrent.
  for (let i = 0; i < rows.length; i++) {
    const dest = rows[i];
    if (dest.unknown || dest.extra <= 0 || (!dest.active && dest.step.durationMs > LAG_MS)) continue;
    for (let j = i - 1; j >= 0 && dest.extra > 0; j--) {
      const source = rows[j];
      if (source.unknown || dest.step.cur.atMs - source.step.cur.atMs > LAG_MS ||
          (!source.active && (dest.active || source.reservedIdle > 0))) break;
      match(source, dest, LAG_MS);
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
      match(source, dest, LAG_MS);
    }
  }

  if (reconcileEvents) {
    // Reservation and settlement may be separated by many compacted readings.
    // When *every* interval in a run has matching billed events, the integral
    // of the local costs is more reliable than a sum of per-step minima.
    // Reconcile only against excess in the same observed active run. Prefer
    // nearby excess and retain the original request timestamps and counts.
    function reconcileRun(start, end, paired) {
      const run = rows.slice(start, end);
      const debits = run.filter(row => transferable(row, paired) > 1e-12);
      if (!debits.length) return;
      const radius = paired ? SHORT_WINDOW_MS : 2 * MAX_SAMPLE_MS;
      let next = 0;
      function matchNearby(source) {
        const supported = paired ? (source.proof?.cost || 0) / capacity : Infinity;
        if (!source.unused || supported <= source.self) return;
        const at = source.step.cur.atMs;
        while (next < debits.length && debits[next].step.cur.atMs < at) next++;
        let leftIndex = next - 1, rightIndex = next;
        while (source.unused > 0 && supported > source.self + 1e-12) {
          const left = debits[leftIndex], right = debits[rightIndex];
          if (!left && !right) break;
          const useEarlier = left && (!right || at - left.step.cur.atMs <= right.step.cur.atMs - at);
          const debit = useEarlier ? debits[leftIndex--] : debits[rightIndex++];
          // For a compacted source the left edge, not the timestamp at
          // which it was finally sampled, bounds the earliest completion.
          if (debit.step.cur.atMs < (paired ? source.step.prev.atMs : at) - radius) { leftIndex = -1; continue; }
          if (debit.step.cur.atMs > at + radius) { rightIndex = debits.length; continue; }
          match(source, debit, radius, paired);
        }
      }
      for (const row of run) matchNearby(row);
      if (!paired) return;

      // A compacted row may have paid for local requests before a delayed
      // charge arrived. Only after all unpaid requests have had first claim
      // can a verified surplus free up that earlier debit for other users.
      // Match a copy so the original local amount never changes here.
      next = 0;
      for (const row of run) {
        if (row.unused > 1e-12 || !row.proof?.idle || !row.proof.cost) continue;
        const missingIdle = row.proof.idle - row.reservedIdle;
        const missingConcurrent = row.proof.concurrent - row.reservedConcurrent;
        const held = Math.min(row.self, missingIdle + missingConcurrent);
        if (held <= 1e-12) continue;
        const claim = { ...row, self: row.self - held, unused: held };
        matchNearby(claim);
        const freed = held - claim.unused;
        const idlePart = Math.min(freed, missingIdle);
        row.reservedIdle += idlePart;
        row.reservedConcurrent += freed - idlePart;
      }
    }
    for (const paired of evidence ? [false, true] : [false]) {
      let start = 0;
      for (let end = 0; end <= rows.length; end++) {
        const row = rows[end];
        if (row && row.active && !row.unknown && !row.step.provisional &&
            row.step.source === 'events' && (row.step.dFrac > 0 ||
              (paired && row.step.dFrac === 0 && row.proof?.cost > 0)) &&
            (paired || row.step.durationMs <= MAX_SAMPLE_MS || row.step.continuous)) continue;
        reconcileRun(start, end, paired);
        // A late debit can land in the first idle reading. The short window
        // must independently confirm both the earlier requests and how much
        // of this reading was actually idle. Never continue across the gap.
        if (paired && row && !row.active && row.proof?.complete && row.reservedIdle > 0) {
          const radius = 2 * MAX_SAMPLE_MS;
          for (let j = end - 1; j >= start && row.extra > 0; j--) {
            const source = rows[j];
            if (row.step.cur.atMs - source.step.cur.atMs > radius) break;
            match(source, row, radius, true);
          }
        }
        start = end + 1;
      }
    }
    if (window === '5h') reconcileShortWindow(rows, capacity);
  }

  return rows.map(({ active, unknown, self, extra, step, reservedIdle, reservedConcurrent, balance }, i) => {
    if (unknown) return { self: 0, concurrent: 0, idle: 0, unknown: drops[i] };
    // Suppress numerical noise from float quota readings without hiding a
    // sizeable concurrent drop just because the local request was large.
    if (active && extra <= Math.max(1e-7, Math.min(1e-5, self * 0.003))) {
      self += extra;
      extra = 0;
    }
    const pending = step.deferIdle && !active;
    const idle = reservedIdle + (active ? 0 : extra);
    return { self, concurrent: active ? extra + reservedConcurrent : 0, idle: pending ? 0 : idle,
      unknown: balance + (pending ? idle : 0) };
  });
}
