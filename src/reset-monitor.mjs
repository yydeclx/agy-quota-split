import { join } from 'node:path';
import manifest from '../plugin.json' with { type: 'json' };
import { readJson, withLedgerLock, writeJsonAtomic } from './ledger-storage.mjs';

export const RESET_SOURCE = 'https://agyresets.com/';
const STATUS_URL = `${RESET_SOURCE}api/v1/status`;
const POLL_MS = 60_000;
const RETRY_MS = [60_000, 120_000, 240_000, 480_000, 900_000];
const STALE_MS = 5 * POLL_MS;
const NOTICE_MS = 15 * POLL_MS;
const MAX_AGE_MS = 24 * 60 * POLL_MS;

const timestamp = value => typeof value === 'string' ? Date.parse(value) : NaN;
const compact = (value, limit) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, limit) : '';

function sourceUrl(entry) {
  const primary = Array.isArray(entry.sources) ? entry.sources.find(source => source?.role === 'primary') : null;
  const url = primary?.url || entry.source?.url;
  const match = typeof url === 'string' && url.match(/^https:\/\/(?:www\.)?(?:x\.com|twitter\.com)\/([a-z0-9_]{1,30})\/status\/(\d{10,25})(?:[?#].*)?$/i);
  return match ? `https://x.com/${match[1]}/status/${match[2]}` : null;
}

function event(entry, type) {
  if (entry === null) return null;
  if (!entry || typeof entry !== 'object') throw new Error('Missing reset event field');
  const at = timestamp(type === 'watch' ? entry.observed_at : entry.announced_at);
  const url = sourceUrl(entry);
  const id = compact(entry.id, 60) || url?.split('/').at(-1) || '';
  const expiry = type === 'watch' ? timestamp(entry.expires_at) : null;
  if (!id || !url || !Number.isFinite(at) || (type === 'watch' && (!Number.isFinite(expiry) || expiry <= at))) {
    throw new Error('Invalid reset event');
  }
  return {
    id, type, at, expiry, url, text: compact(entry.text, 380),
    kind: type === 'reset' ? compact(entry.kind, 24) : null,
    level: type === 'watch' && entry.level === 'strong' ? 'strong' : null,
    models: Array.isArray(entry.models) ? entry.models.slice(0, 8).map(model => compact(model, 40)).filter(Boolean) : [],
    plans: Array.isArray(entry.plans) ? entry.plans.slice(0, 8).map(plan => compact(plan, 40)).filter(Boolean) : []
  };
}

export function parseResetStatus(payload) {
  if (payload?.meta?.api_version !== 'v1' || !payload.data) throw new Error('Invalid AGY Resets response');
  const { latest_reset, scheduled_reset, active_watch } = payload.data;
  return { latest: event(latest_reset, 'reset'), scheduled: event(scheduled_reset, 'scheduled'), watch: event(active_watch, 'watch') };
}

function label(item) {
  const modelNames = { gemini: 'Gemini', argon: 'Argon', neon: 'Neon', all: '全部模型', 'claude/gpt': 'Claude / GPT' };
  const planNames = { all: '全员', paid: '付费套餐', ultra: 'Ultra', pro: 'Pro', free: '免费套餐' };
  const translate = (values, names) => values.filter(value => !['unspecified', 'unknown'].includes(value.toLowerCase()))
    .map(value => Object.hasOwn(names, value.toLowerCase()) ? names[value.toLowerCase()] : value);
  const models = translate(item.models, modelNames).join(' / ');
  const plans = translate(item.plans, planNames).join(' / ');
  return { ...item, scope: [models, plans].filter(Boolean).join(' · ') || '范围待说明' };
}

export function createResetMonitor({ ledgerDir, fetchStatus = fetch, clock = Date.now } = {}) {
  const file = join(ledgerDir, 'public-reset-cache.json');
  const cachedEvent = value => value === null || (value && Number.isFinite(value.at) &&
    typeof value.id === 'string' && Array.isArray(value.models) && Array.isArray(value.plans) &&
    [...value.models, ...value.plans].every(name => typeof name === 'string'));
  const read = () => {
    try { return readJson(file, null, value => value?.version === 1 && Number.isFinite(value.checkedAt) &&
      Array.isArray(value.seen) && value.status && [value.status.latest, value.status.scheduled, value.status.watch].every(cachedEvent)); }
    catch { return null; }
  };
  let cache = read();
  let nextPoll = cache ? cache.checkedAt + POLL_MS : 0;
  let failures = 0;
  let pending = null;
  let inFlight;
  let stopped = false;
  let controller;

  function update() {
    return (async () => {
      controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
      try {
        const response = await fetchStatus(STATUS_URL, { signal, redirect: 'error',
          headers: { Accept: 'application/json', 'User-Agent': `AgyQuotaSplit/${manifest.version}` } });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const status = parseResetStatus(await response.json());
        const now = clock();
        if (stopped) return;
        const seenKey = item => `${item.type}:${item.id}${item.level === 'strong' ? ':strong' : ''}`;
        withLedgerLock(file, () => {
          const previous = read() || cache;
          const signals = [status.latest, status.scheduled, status.watch].filter(Boolean);
          const prior = new Set(previous?.seen || []);
          const notice = previous && signals.find(item => item.at <= now && now - item.at <= MAX_AGE_MS &&
            (item.expiry === null || item.expiry > now) && !prior.has(seenKey(item)) &&
            item.at >= (previous.status[item.type === 'reset' ? 'latest' : item.type]?.at || 0));
          const seen = [...new Set([...prior, ...signals.map(seenKey)])].slice(-120);
          const record = { version: 1, checkedAt: now, status, seen };
          writeJsonAtomic(file, record);
          cache = record;
          if (notice) pending = { notice: label(notice), until: now + NOTICE_MS };
        });
        failures = 0;
        nextPoll = now + POLL_MS;
      } catch {
        const delay = RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)];
        nextPoll = clock() + delay;
      } finally { controller = undefined; }
    })();
  }

  function refresh() {
    if (inFlight) return inFlight;
    if (stopped || clock() < nextPoll) return Promise.resolve();
    inFlight = update().finally(() => { inFlight = undefined; });
    return inFlight;
  }

  return {
    refresh,
    snapshot() {
      const now = clock();
      if (!cache) return { state: failures ? 'unavailable' : 'waiting', checkedAt: null };
      const { latest, scheduled, watch } = cache.status;
      return { state: now - cache.checkedAt > STALE_MS ? 'stale' : failures ? 'cached' : 'fresh', checkedAt: cache.checkedAt,
        latest: latest && label(latest), scheduled: scheduled && label(scheduled), watch: watch?.expiry > now ? label(watch) : null };
    },
    peekNotice() {
      const now = clock();
      return pending?.until > now && (pending.notice.expiry == null || pending.notice.expiry > now) ? pending.notice : null;
    },
    consumeNotice(notice) { if (pending?.notice === notice) pending = null; },
    stop() { stopped = true; controller?.abort(); }
  };
}
