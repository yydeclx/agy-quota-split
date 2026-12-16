import { App } from '@modelcontextprotocol/ext-apps';
import manifest from '../plugin.json' with { type: 'json' };
import { createNativeTransport } from './native-transport.mjs';
import { applyPanelTheme } from './panel-theme.mjs';
import { quotaBreakdown } from './quota-breakdown.mjs';

applyPanelTheme(window.__QUOTA_SPLIT_NATIVE__?.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));

const state = {
  report: window.__QUOTA_SPLIT_NATIVE__?.initialReport || null,
  visible: !window.__QUOTA_SPLIT_NATIVE__,
  selectedEmail: '',
  followActiveAccount: true,
  selectedPool: '',
  segWindow: '5h',
  editingMeta: false,
  metaDraft: null,
  historyOpen: false,
  segmentsOpen: false,
  overviewExtraOpen: false,
  overviewAccountsOpen: false,
  loading: false,
  error: ''
};
let resetBarHtml = '';

function fmtTokens(n) {
  if (!Number.isFinite(n) || n < 0) return '未知 Token';
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)}k`;
  return `${Math.round(n)}`;
}

function fmtTime(ms, withDate = false) {
  if (!Number.isFinite(ms) || ms <= 0) return '-';
  const d = new Date(ms);
  const pad = v => String(v).padStart(2, '0');
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (!withDate) return hm;
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${hm}`;
}

function fmtResetCountdown(resetTimeMs, nowMs = Date.now(), estimated = false) {
  if (!Number.isFinite(resetTimeMs) || resetTimeMs <= 0) return '重置时间尚未提供';
  const remainingMs = resetTimeMs - nowMs;
  if (remainingMs <= 0) return '已到重置时间';
  const minutes = Math.max(1, estimated ? Math.ceil(remainingMs / 60_000) : Math.floor(remainingMs / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  return days > 0
    ? `${days}天${hours}小时后重置`
    : `${hours}小时${minutes % 60}分后重置`;
}

function renderWeeklyCountdown(at, estimated = false) {
  if (!Number.isFinite(at) || at <= 0) return '<span class="ov-reset">重置时间尚未提供</span>';
  const title = estimated ? `按确认时刻估算 · 预计重置 ${fmtTime(at, true)}，以实际采样为准` : `周额度重置 ${fmtTime(at, true)}（本地时间）`;
  return `<time class="ov-reset num" datetime="${new Date(at).toISOString()}" title="${esc(title)}" ${estimated ? 'data-estimated-reset' : ''}>${estimated ? '预计 ' : ''}${fmtResetCountdown(at, Date.now(), estimated)}</time>`;
}

function updateResetCountdowns() {
  const nowMs = Date.now();
  document.querySelectorAll('time.ov-reset').forEach(el => {
    const estimated = el.hasAttribute('data-estimated-reset');
    el.textContent = (estimated ? '预计 ' : '') + fmtResetCountdown(Date.parse(el.dateTime), nowMs, estimated);
  });
}

function fmtDateShort(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '-';
  const d = new Date(ms);
  const pad = v => String(v).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function acctDisplayName(acct) {
  if (!acct) return '默认账号';
  if (acct.alias) return acct.alias;
  const email = acct.email || '';
  const at = email.indexOf('@');
  if (at > 0) return email.slice(0, at);
  return email || '默认账号';
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderRenewBadge(acct) {
  const parts = [];
  if (acct.monthlyFee != null) parts.push(`¥${acct.monthlyFee}/月`);
  if (acct.daysToRenew != null) {
    if (acct.daysToRenew < 0) {
      parts.push(`<span class="tag tag-danger">已到期 ${Math.abs(acct.daysToRenew)} 天</span>`);
    } else if (acct.daysToRenew <= 3) {
      parts.push(`<span class="tag tag-warn">${acct.daysToRenew === 0 ? '今日续费' : `${acct.daysToRenew} 天后续费`}</span>`);
    } else {
      parts.push(`<span class="muted">剩 ${acct.daysToRenew} 天</span>`);
    }
  }
  return parts.length ? `<span class="renew-meta num">${parts.join(' | ')}</span>` : '';
}

function calcWeeklyPace(item, nowMs) {
  if (!item || !Number.isFinite(item.resetTimeMs) || quotaStatus(item).stale) return null;
  const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
  const remainPct = Math.max(0, Math.min(100, item.remainingFraction * 100));
  const expectedRemainPct = item.isExpired
    ? 0
    : Math.max(0, Math.min(100, ((item.resetTimeMs - nowMs) / SEVEN_DAYS_MS) * 100));
  const expectedUsedPct = 100 - expectedRemainPct;
  const diffPct = remainPct - expectedRemainPct;
  const isSaved = diffPct >= -0.05;
  const absDiff = Math.abs(diffPct);
  return { remainPct, expectedRemainPct, expectedUsedPct, diffPct, isSaved, absDiff };
}

function quotaStatus(item) {
  const sampledAt = item.sampledAtMs || item.lastAtMs;
  const stale = !Number.isFinite(sampledAt) || sampledAt <= 0 || Date.now() - sampledAt > 15 * 60 * 1000;
  const title = `最近采样：${fmtTime(sampledAt, true)}`;
  return { stale, title };
}

const fractionIsValid = value => Number.isFinite(value) && value >= 0 && value <= 1;

function percent(fraction, decimals = 1, consumption = false) {
  if (!fractionIsValid(fraction)) return '—';
  const amount = (fraction * 100).toFixed(decimals);
  if (fraction > 0 && Number(amount) === 0) return `<${(10 ** -decimals).toFixed(decimals)}%`;
  return `${consumption && fraction > 0 ? '-' : ''}${amount}%`;
}

const usageText = (fraction, decimals) => percent(fraction, decimals, true);
const attributionFields = [
  { tone: 'self', label: '本人消耗', title: '本机根据使用记录和额度变化估算的本人消耗' },
  { tone: 'concurrent', label: '并发他人', title: '本机使用期间，估算由他人同时消耗的额度' },
  { tone: 'other', label: '空窗他人', title: '额度下降时本机未观测到使用，可能来自其他设备' }
];

function quotaView(item) {
  if (!fractionIsValid(item?.remainingFraction)) return null;
  const noSamples = item.snapshotOnly || item.sampleCount === 0;
  const read = value => !noSamples && fractionIsValid(value) ? value : null;
  const self = read(item.selfFraction);
  const other = read(item.otherFraction);
  const concurrent = read(item.concurrentSplitOther);
  let idle = read(item.idleOtherFraction);
  // Older reports kept the concurrent part and the total, but no idle field.
  // A total alone (or an explicitly missing split) cannot identify either part.
  if (!Object.hasOwn(item, 'idleOtherFraction') && other != null && concurrent != null && other >= concurrent) {
    idle = other - concurrent;
  }
  const split = (concurrent ?? 0) + (idle ?? 0);
  const parts = quotaBreakdown({ ...item, selfFraction: self, otherFraction: other ?? split });
  const splitScale = split > 0 ? Math.min(parts.scale, parts.other / split) : parts.scale;
  const unsplit = parts.other - split * splitScale;
  const gap = Math.min(parts.used, parts.untracked + unsplit);
  const untracked = gap > 1e-12 ? gap : 0;
  const incomplete = untracked > 0 || item.cycleLocalRequests === null || item.cycleLocalTokens === null;
  const scaled = (value, scale) => {
    if (value == null || (value > 0 && !scale)) return null;
    const fraction = value * scale;
    return fraction > 1e-12 ? fraction : incomplete ? null : 0;
  };
  const values = [scaled(self, parts.scale), scaled(concurrent, splitScale), scaled(idle, splitScale)];
  const metrics = attributionFields.map((field, index) => ({ ...field, fraction: values[index] }));
  const reasons = [];
  if (parts.initial > 1e-12) reasons.push('追踪前已消耗');
  if (parts.unknown > 1e-12) reasons.push('缺少有效记录');
  if (unsplit > 1e-12) reasons.push('无法区分并发与空窗');
  const note = untracked ? `${percent(untracked)} 未计入三项（${reasons.join('、')}）` : '';
  return { remaining: parts.remaining, used: parts.used, metrics, untracked, note };
}

function metricTitle(metric) {
  return metric.fraction == null ? `${metric.title} · 数据不足，暂无法估算` : metric.title;
}

function renderMetricGrid(view) {
  const metrics = view?.metrics ?? attributionFields;
  return `<div class="metrics-grid" data-count="${metrics.length}">${metrics.map(metric => `
    <div class="metric-cell" title="${esc(metricTitle(metric))}">
      <span class="metric-k"><span class="dot ${metric.tone}"></span>${metric.label}</span>
      <span class="metric-v num ${metric.fraction == null ? 'muted' : `${metric.tone}-text`}">${esc(usageText(metric.fraction))}</span>
    </div>
  `).join('')}</div>`;
}

function renderInlineMetrics(view) {
  return (view?.metrics ?? attributionFields).map(metric => {
    const text = esc(usageText(metric.fraction));
    return `<span class="${metric.tone}-text" title="${esc(metricTitle(metric))}" aria-label="${metric.label} ${text}">${metric.label.slice(0, 2)}<span class="metric-suffix">${metric.label.slice(2)}</span> ${text}</span>`;
  }).join('');
}

function barAttributes(item, view) {
  const breakdown = view.metrics.map(({ label, fraction }) => `${label} ${percent(fraction)}`);
  if (view.note) breakdown.push(`灰纹 ${view.note}`);
  const valueText = `已用 ${percent(view.used)} · ${breakdown.join(' · ')}`;
  return `role="meter" aria-label="额度已用" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${(view.used * 100).toFixed(2)}" aria-valuetext="${esc(valueText)}" title="${esc(`${quotaStatus(item).title} · ${valueText}`)}"`;
}

function renderUsageSegments(view) {
  const segments = [...view.metrics, { tone: 'untracked', fraction: view.untracked }];
  return segments.filter(({ fraction }) => fraction > 0).map(({ tone, fraction }) =>
    `<div class="seg-${tone}" style="width:${fraction * 100}%"></div>`
  ).join('');
}

function renderWeeklyActivation(account) {
  const reminder = account.weeklyActivation;
  if (!reminder) return '';
  const title = reminder.type === 'weekly-all' ? '全体重置 · 待激活' : '周额度待激活';
  return `<div class="weekly-activation-note">
    <strong>${title}</strong>
    <button type="button" class="weekly-confirm" data-confirm-activation="${esc(account.email)}" data-activation-id="${esc(reminder.id)}"
      title="确认已在其他设备激活，从现在开始估算倒计时" ${state.loading || !reminder.id ? 'disabled' : ''}>已激活</button>
  </div>`;
}

function poolsWithEstimates(account, estimates = account.weeklyEstimates || []) {
  const pools = account.pools || [];
  return [...pools, ...estimates.filter(item => !pools.some(pool => pool.pool === item.pool))];
}

function renderOverviewStrip(accounts, selectedEmail, nowMs) {
  if (!accounts.length) return '';
  const cardsHtml = accounts
    .map((a, index) => {
      const isSelected = a.email === selectedEmail;
      const label = acctDisplayName(a);
      const liveDot = a.isActive ? `<span class="live-dot" title="当前登录账号"></span>` : '';
      const activeTag = a.isActive ? `<span class="ov-active-tag">当前</span>` : '';
      const renewHtml = renderRenewBadge(a);
      const estimates = new Map((a.weeklyEstimates || []).map(item => [item.pool, item]));
      const pools = poolsWithEstimates(a);

      const poolRowsHtml = pools.length
        ? pools
            .map(p => {
              const w = p.weekly;
              const estimate = estimates.get(p.pool);
              const extraAttrs = p.pool === 'claude' ? `data-overview-extra${state.overviewExtraOpen ? '' : ' hidden'}` : '';
              const shortPool = p.poolLabel.includes('Claude') ? 'Claude / GPT' : p.poolLabel;
              const view = quotaView(w);
              if (!view) {
                return `
                  <div class="ov-pool-row" ${extraAttrs}>
                    <span class="ov-pool-name">${esc(shortPool)}</span>
                    ${estimate ? renderWeeklyCountdown(estimate.resetTimeMs, true) : '<span class="muted tiny">暂无周限额采样</span>'}
                  </div>
                `;
              }
              const { stale } = quotaStatus(w);
              const pace = calcWeeklyPace(w, nowMs);
              const remainPct = view.remaining * 100;
              const remainCls = remainPct < 15 ? 'danger-text' : remainPct < 30 ? 'warn-text' : '';

              let paceBadge = '';
              let markerHtml = '';
              if (pace) {
                if (w.isExpired) {
                  paceBadge = `<span class="pace-pill is-neutral">已结束</span>`;
                } else if (pace.isSaved) {
                  paceBadge = `<span class="pace-pill is-save">省 ${pace.absDiff.toFixed(1)}%</span>`;
                } else {
                  paceBadge = `<span class="pace-pill is-over">超 ${pace.absDiff.toFixed(1)}%</span>`;
                }
                if (!w.isExpired) {
                  markerHtml = `<div class="ov-time-marker" style="left:${pace.expectedUsedPct.toFixed(2)}%"></div>`;
                }
              }

              const surgeBadge = w.hasSurgeAlert ? `<span class="tag tag-danger">猛刷</span>` : '';
              const resetHtml = renderWeeklyCountdown(estimate?.resetTimeMs ?? w.resetTimeMs, Boolean(estimate));
              return `
                <div class="ov-pool-item" ${stale ? 'data-stale' : ''} ${extraAttrs}>
                  <div class="ov-pool-top">
                    <span class="ov-pool-name">${esc(shortPool)}</span>
                    ${resetHtml}
                    <div class="ov-pool-metrics num">
                      ${stale ? '<span class="pace-pill is-neutral" title="这是该账号上次采样的额度，尚未获得新数据">上次采样</span>' : surgeBadge}
                      ${paceBadge}
                      <span class="ov-remain ${remainCls}">${esc(percent(view.remaining))}</span>
                    </div>
                  </div>
                  <div class="ov-bar-track" ${barAttributes(w, view)}>
                    ${renderUsageSegments(view)}
                    ${markerHtml}
                  </div>
                  <div class="ov-pool-sub num">${renderInlineMetrics(view)}</div>
                </div>
              `;
            })
            .join('')
        : `<div class="muted tiny">暂无模型池采样</div>`;

      return `
        <article class="ov-card ${isSelected ? 'active' : ''}" ${a.weeklyActivation ? 'data-weekly-activation' : ''} ${index >= 3 ? `data-overview-more${state.overviewAccountsOpen ? '' : ' hidden'}` : ''}>
          <button type="button" class="ov-card-select" data-email="${esc(a.email)}" aria-label="查看 ${esc(label)} 的额度" aria-pressed="${isSelected}" title="${esc(a.email)}"></button>
          <div class="ov-card-head">
            <div class="ov-card-title-wrap">
              ${liveDot}
              <span class="ov-card-title">${esc(label)}</span>
              ${activeTag}
            </div>
            ${renewHtml}
          </div>
          ${renderWeeklyActivation(a)}
          <div class="ov-pools">${poolRowsHtml}</div>
        </article>
      `;
    })
    .join('');

  return `
    <div class="overview-section">
      <div class="overview-grid" id="quotaOverviewGrid" style="--account-columns:${Math.min(3, accounts.length)}">${cardsHtml}</div>
    </div>
  `;
}

function renderBucketCard(item, title, estimatedAt) {
  const isWeekly = title.includes('周') || item?.window === 'weekly';
  const kindCls = isWeekly ? 'card-weekly' : 'card-5h';
  const periodPill = isWeekly
    ? `<span class="period-pill is-7d">7D</span>`
    : `<span class="period-pill is-5h">5H</span>`;
  const estimatedHeader = estimatedAt ? `<span class="reset-chip">${renderWeeklyCountdown(estimatedAt, true)}</span>` : '';

  const view = quotaView(item);
  if (!view) {
    return `
      <div class="card ${kindCls}">
        <div class="row">
          <div class="row-left">${periodPill}<span class="card-title">${esc(title)}</span></div>
          ${estimatedHeader || '<span class="muted tiny">暂无采样</span>'}
        </div>
        ${renderMetricGrid(view)}
      </div>
    `;
  }

  const remainPct = view.remaining * 100;
  const resetStr = fmtTime(item.resetTimeMs, isWeekly);
  const remainCls = remainPct < 15 ? 'danger-text' : remainPct < 30 ? 'warn-text' : '';
  const localBrief = Number.isFinite(item.cycleLocalRequests) && item.cycleLocalRequests >= 0
    ? `${item.cycleLocalRequests}次 / ${fmtTokens(item.cycleLocalTokens)}` : '暂无本机计数';
  const remainingRow = `<div class="pace-val-row">
    <span class="pace-v num ${remainCls}">${esc(percent(view.remaining))}</span>
    <span class="pace-sub num muted" title="${esc(localBrief)}">${esc(localBrief)}</span>
  </div>`;

  const badges = [];
  if (item.isExpired && !estimatedAt) badges.push(`<span class="tag tag-warn">已过期</span>`);
  else if (quotaStatus(item).stale) badges.push(`<span class="tag" title="${esc(quotaStatus(item).title)}">上次采样 ${fmtTime(item.sampledAtMs || item.lastAtMs, true)}</span>`);
  if (item.hasSurgeAlert) badges.push(`<span class="tag tag-danger" title="本机未观测到使用时，额度在短时间内大幅下降">猛刷</span>`);

  // Weekly compact dual-column pace bar + time marker
  let paceBlock = '';
  let timeMarkerHtml = '';
  if (isWeekly && Number.isFinite(item.resetTimeMs) && !quotaStatus(item).stale) {
    const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
    const nowMs = state.report?.generatedAtMs || Date.now();
    const expectedRemainPct = item.isExpired
      ? 0
      : Math.max(0, Math.min(100, ((item.resetTimeMs - nowMs) / SEVEN_DAYS_MS) * 100));
    const expectedUsedPct = 100 - expectedRemainPct;
    const diffPct = remainPct - expectedRemainPct;
    const isSaved = diffPct >= -0.05;
    const absDiff = Math.abs(diffPct);
    const pillHtml = item.isExpired
      ? `<span class="pace-pill is-neutral">已结束</span>`
      : isSaved
        ? `<span class="pace-pill is-save">节省 ${absDiff.toFixed(1)}%</span>`
        : `<span class="pace-pill is-over">超出 ${absDiff.toFixed(1)}%</span>`;

    if (!item.isExpired) {
      timeMarkerHtml = `<div class="time-marker" style="left:${expectedUsedPct.toFixed(2)}%" title="时间进度参考线：此时应已用 ${expectedUsedPct.toFixed(1)}%，应剩余 ${expectedRemainPct.toFixed(1)}%"></div>`;
    }

    paceBlock = `
      <div class="pace-box">
        <div class="pace-col">
          <span class="pace-k">当前周剩</span>
          ${remainingRow}
        </div>
        <div class="pace-divider"></div>
        <div class="pace-col">
          <span class="pace-k">时间应剩</span>
          <div class="pace-val-row">
            <span class="pace-v num">${expectedRemainPct.toFixed(1)}%</span>
            ${pillHtml}
          </div>
        </div>
      </div>
    `;
  }

  const h5SummaryBlock = paceBlock
    ? ''
    : `
      <div class="pace-box h5-summary">
        <div class="pace-col">
          <span class="pace-k">当前剩余</span>
          ${remainingRow}
        </div>
        <div class="pace-divider"></div>
        <div class="pace-col">
          <span class="pace-k">${isWeekly ? '本周已用' : '本窗口已用'}</span>
          <span class="pace-v num">${esc(percent(view.used))}</span>
        </div>
      </div>
    `;

  const headerRight = estimatedHeader || `<span class="reset-chip num muted">${Number.isFinite(item.resetTimeMs) ? `重置 ${esc(resetStr)}` : '重置时间尚未提供'}</span>`;

  return `
    <div class="card ${kindCls}">
      <div class="row">
        <div class="row-left">
          ${periodPill}
          <span class="card-title">${esc(title)}</span>
          ${badges.join('')}
        </div>
        ${headerRight}
      </div>

      ${paceBlock}
      ${h5SummaryBlock}

      <div class="seg-bar-wrap">
        <div class="seg-bar" ${barAttributes(item, view)}>
          ${renderUsageSegments(view)}
        </div>
        ${timeMarkerHtml}
      </div>

      ${renderMetricGrid(view)}
    </div>
  `;
}

function renderSegments(poolObj) {
  const activeItem = state.segWindow === 'weekly' ? poolObj?.weekly : poolObj?.fiveHour;
  const segs = activeItem?.recentSegments || [];
  const [self, concurrent, idle] = attributionFields;

  const segRows = segs.length
    ? segs
        .map(s => {
          const isSelf = s.kind === 'self';
          const isIdle = s.kind === 'other' && s.requests === 0;
          const hasSplit = isSelf && (s.concurrent || (fractionIsValid(s.otherSplitFraction) && s.otherSplitFraction > 0));
          const field = hasSplit ? concurrent : isSelf ? self : isIdle ? idle : null;
          const rangeStr = `${fmtTime(s.startMs)} - ${fmtTime(s.endMs)}`;
          const detail = isSelf
            ? Number.isFinite(s.requests) && s.requests >= 0 ? `${s.requests} 次 (${fmtTokens(s.tokens)})` : '暂无本机计数'
            : isIdle ? '本机未观测到使用' : '';
          const hint = field?.title ?? `计数缺失、回退或不一致，未计入三项${fractionIsValid(s.deltaFraction) ? `（${percent(s.deltaFraction, 2)}）` : ''}`;
          const surge = isIdle && s.surge;
          return `
            <div class="seg-row ${surge ? 'is-surge' : ''}" title="${esc(hint)}">
              <div class="seg-left">
                <span class="seg-badge ${field ? `is-${field.tone}` : 'muted'}">${hasSplit ? '并发' : field?.label ?? '缺测'}</span>
                ${surge ? '<span class="tag tag-danger">猛刷</span>' : ''}
                <span class="num muted">${esc(rangeStr)}</span>
              </div>
              <div class="seg-right num">
                <span class="muted">${esc(detail)}</span>
                <span class="seg-delta ${isSelf ? 'self-text' : isIdle ? 'other-text' : 'muted'}">${hasSplit ? `${self.label} ` : ''}${field ? esc(usageText(s.deltaFraction, 2)) : '—'}</span>
                ${hasSplit ? `<span class="seg-delta concurrent-text">${concurrent.label} ${esc(usageText(s.otherSplitFraction, 2))}</span>` : ''}
              </div>
            </div>
          `;
        })
        .join('')
    : `<div class="empty-seg muted">暂无新的分段记录，随着对话与挂机空窗会自动归档</div>`;

  return `
    <div class="seg-section">
      <div class="row">
        <span class="section-label">断续分段明细<button type="button" id="toggleSegmentsBtn" class="list-more" aria-controls="segmentList" hidden></button></span>
        <div class="mini-tabs">
          <button type="button" class="mini-tab ${state.segWindow === '5h' ? 'active' : ''}" data-seg="5h">5 小时</button>
          <button type="button" class="mini-tab ${state.segWindow === 'weekly' ? 'active' : ''}" data-seg="weekly">周限额</button>
        </div>
      </div>
      <div class="seg-list" id="segmentList">${segRows}</div>
    </div>
  `;
}

function renderHistory(poolObj) {
  const prevs = poolObj?.previousWeeklies || [];
  const countText = prevs.length ? `${prevs.length} 轮` : '暂无往期';
  let listHtml = '';
  if (!prevs.length) {
    listHtml = `<div class="empty-seg muted">本轮周限额结束后，会自动在此留存过去 4 周的历史账单</div>`;
  } else {
    listHtml = `<div class="hist-list">${prevs
      .map(w => {
        const span = `${fmtDateShort(w.cycleStartMs)} ~ ${fmtDateShort(w.resetTimeMs)}`;
        const view = quotaView(w);
        const requests = Number.isFinite(w.cycleLocalRequests) && w.cycleLocalRequests >= 0
          ? `<span class="muted">(${w.cycleLocalRequests}次)</span>` : '';
        return `
          <div class="hist-row num"${view?.note ? ` title="${esc(view.note)}"` : ''}>
            <div class="hist-left">
              <span class="strong">${esc(span)}</span>
              ${w.hasSurgeAlert ? '<span class="tag tag-danger">猛刷</span>' : ''}
            </div>
            <div class="hist-right">${renderInlineMetrics(view)}${requests}</div>
          </div>
        `;
      })
      .join('')}</div>`;
  }

  return `
    <div class="hist-section ${state.historyOpen ? 'is-open' : ''}">
      <button type="button" class="hist-toggle" id="toggleHistoryBtn" aria-controls="historyList" aria-expanded="${state.historyOpen}">
        <span class="hist-title">历史周账单（${esc(countText)}）</span>
        <span class="hist-toggle-hint muted">${state.historyOpen ? '收起' : '展开'}</span>
      </button>
      <div class="hist-body" id="historyList">${listHtml}</div>
    </div>
  `;
}

const resetSite = 'https://agyresets.com/';
const resetNames = { reset: '重置已公告', scheduled: '重置预告', watch: '观察信号' };

function renderResetMonitor() {
  const monitor = state.report?.publicReset;
  if (!monitor) return '';
  const fresh = monitor.state === 'fresh';
  const item = fresh && (monitor.scheduled || monitor.watch) || monitor.latest;
  const status = fresh ? (monitor.scheduled ? '有预告' : monitor.watch ? '有信号' : '暂无预告')
    : ({ cached: '暂用缓存', stale: '数据待更新', waiting: '等待首次检查', unavailable: '暂不可用' }[monitor.state] || '等待更新');
  const tone = !fresh ? 'quiet' : monitor.scheduled || monitor.watch ? 'signal' : 'live';
  const eventLabel = item ? `${resetNames[item.type] || '最近公告'} · ` : '';
  const summary = item?.scope || (fresh ? '暂无公开重置记录' : '等待 AGY Resets 返回公告');
  const eventTime = item ? fmtTime(item.at, true) : '';
  const summaryTitle = [eventLabel + summary, eventTime, item?.text].filter(Boolean).join(' · ');
  const checked = monitor.checkedAt ? `上次成功检查 ${fmtTime(monitor.checkedAt, true)}` : '尚未成功检查';
  return `<section class="reset-monitor reset-monitor-bar" aria-label="公开重置监测" title="${esc(summaryTitle)}" data-state="${esc(monitor.state)}">
    <span class="reset-monitor-title"><span class="reset-dot ${tone}" aria-hidden="true"></span><span><span class="reset-title-prefix">公开</span>重置监测</span></span>
    <span class="reset-monitor-summary num" title="${esc(summaryTitle)}">
      <span class="reset-monitor-event">${eventLabel}<span class="reset-monitor-scope">${esc(summary)}</span></span>
      ${eventTime ? `<span class="reset-monitor-time">${esc(eventTime)}</span>` : ''}
    </span>
    <span class="reset-monitor-state ${tone}" title="${esc(checked)}">${status}</span>
    <span class="reset-monitor-links">
      ${item?.url ? `<button type="button" class="reset-link" data-reset-link="${esc(item.url)}" aria-label="查看重置公告原帖">原帖 ↗</button>` : ''}
      <button type="button" class="reset-link reset-source" data-reset-link="${resetSite}" title="数据来源 AGY Resets" aria-label="数据来源 AGY Resets">AGY<span class="reset-source-suffix"> Resets</span></button>
    </span>
  </section>`;
}

function renderOverviewToolbar(accounts = [], syncedTime = '') {
  const hiddenPending = accounts.slice(3).filter(account => account.weeklyActivation).length;
  return `<div class="overview-head">
    <div class="overview-heading">
      ${accounts.length ? '<span class="section-label overview-heading-title">多账号周限额总览</span>' : ''}
      <span class="muted num tiny">自动归档${syncedTime ? ` | 更新 ${esc(syncedTime)}` : ''}</span>
    </div>
    <div class="overview-actions" role="group" aria-label="额度总览操作">
      ${accounts.length > 3 ? `<button type="button" class="overview-toggle" id="toggleOverviewAccounts" aria-expanded="${state.overviewAccountsOpen}" aria-controls="quotaOverviewGrid" aria-label="${state.overviewAccountsOpen ? '收起' : '展开'}更多账号（${accounts.length - 3}）${hiddenPending ? `，${hiddenPending} 个待激活` : ''}">
        <span>更多账号</span><span class="overview-count" ${hiddenPending ? 'data-weekly-activation' : ''}>${hiddenPending ? `${hiddenPending} 个待激活` : accounts.length - 3}</span>
        <svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true"><path d="m4 6 4 4 4-4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>` : ''}
      ${accounts.length ? `<button type="button" class="overview-toggle" id="toggleOverviewExtra" aria-expanded="${state.overviewExtraOpen}" aria-controls="quotaOverviewGrid" aria-label="${state.overviewExtraOpen ? '收起' : '展开'} Claude / GPT 额度">
        <span>Claude / GPT</span>
        <svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true"><path d="m4 6 4 4 4-4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>` : ''}
      <button type="button" class="btn" id="refreshBtn" ${state.loading ? 'disabled' : ''}>${state.loading ? '同步中' : '刷新'}</button>
    </div>
  </div>`;
}

function openResetLink(url) {
  if (url !== resetSite && !/^https:\/\/x\.com\/[a-z0-9_]{1,30}\/status\/\d{10,25}$/i.test(url)) return;
  void Promise.resolve(app.openLink({ url })).catch(() => {});
}

function showResetNotice(item) {
  const activation = item?.type === 'weekly-account' || item?.type === 'weekly-all';
  const title = activation ? item.title : item && resetNames[item.type];
  if (!title) return;
  document.querySelector('.reset-panel-notice')?.remove();
  const notice = document.createElement('aside');
  notice.className = 'reset-monitor reset-panel-notice';
  notice.dataset.tone = item.type === 'reset' ? 'live' : 'signal';
  notice.setAttribute('role', 'status');
  notice.innerHTML = `<div class="reset-monitor-head"><strong>${esc(title)}</strong><button type="button" class="reset-link" aria-label="关闭提醒">×</button></div>
    <p>${activation ? esc(item.detail) : `${esc(item.scope)} · ${esc(fmtTime(item.at, true))}`}</p>
    ${item.url ? '<button type="button" class="reset-link" aria-label="查看 AGY Resets 原帖">查看原帖 ↗</button>' : ''}`;
  notice.querySelector('button').onclick = () => notice.remove();
  const source = notice.querySelector(':scope > button');
  if (source) source.onclick = () => openResetLink(item.url);
  document.body.append(notice);
  setTimeout(() => notice.remove(), 18_000);
}

function render() {
  const root = document.getElementById('root');
  if (!root) return;
  const resetSlot = document.getElementById('panelResetSlot');
  const nextResetBar = renderResetMonitor();
  if (resetSlot && nextResetBar !== resetBarHtml) {
    resetSlot.innerHTML = nextResetBar;
    resetBarHtml = nextResetBar;
  }

  if (!state.report) {
    root.innerHTML = `
      <div class="wrap">
        ${renderOverviewToolbar()}
        <div class="card muted">${state.error ? esc(state.error) : '正在读取本机配额记录...'}</div>
      </div>
    `;
    bindEvents();
    return;
  }

  const accounts = state.report.accounts || [];
  if (!accounts.length) {
    root.innerHTML = `
      <div class="wrap">
        ${renderOverviewToolbar([], fmtTime(state.report.generatedAtMs))}
        <div class="card muted">暂未找到 agy-powertools 的配额采样文件（quota-samples.json），请确认已启用 agy-powertools。</div>
      </div>
    `;
    bindEvents();
    return;
  }

  if (state.followActiveAccount || !accounts.some(a => a.email === state.selectedEmail)) {
    const active = accounts.find(a => a.email === state.report.activeEmail) || accounts.find(a => a.isActive) || accounts[0];
    if (state.selectedEmail !== active.email) state.selectedPool = '';
    state.selectedEmail = active.email;
  }
  const acct = accounts.find(a => a.email === state.selectedEmail) || accounts[0];
  const pools = poolsWithEstimates(acct, (acct.weeklyEstimates || []).filter(item => item.pool));
  if (!pools.some(p => p.pool === state.selectedPool)) {
    state.selectedPool = pools[0]?.pool || '';
  }
  const poolObj = pools.find(p => p.pool === state.selectedPool) || pools[0];
  const estimates = acct.weeklyEstimates || [];
  const estimatedAt = (estimates.find(item => item.pool === poolObj?.pool) || estimates.find(item => !item.pool))?.resetTimeMs;

  const acctTabsHtml = accounts
    .map(a => {
      const label = acctDisplayName(a);
      const liveDot = a.isActive ? `<span class="live-dot" title="当前登录账号"></span>` : '';
      const dueDot = a.daysToRenew != null && a.daysToRenew <= 3 ? `<span class="due-dot" title="临近续费"></span>` : '';
      return `<button type="button" class="pill ${a.email === acct.email ? 'active' : ''}" ${a.weeklyActivation ? 'data-weekly-activation' : ''} data-email="${esc(a.email)}" title="${esc(a.email)}">${liveDot}<span>${esc(label)}</span>${dueDot}${a.weeklyActivation ? '<span class="weekly-pill-label">待激活</span>' : ''}</button>`;
    })
    .join('');

  const poolTabsHtml = pools
    .map(p => `<button type="button" class="pool-tab ${p.pool === poolObj?.pool ? 'active' : ''}" data-pool="${esc(p.pool)}">${esc(p.poolLabel)}</button>`)
    .join('');

  const nowMs = state.report.generatedAtMs || Date.now();
  const syncedTime = fmtTime(nowMs);
  const overviewHtml = renderOverviewStrip(accounts, acct.email, nowMs);
  const globalPending = accounts.filter(account => account.weeklyActivation?.type === 'weekly-all').length;

  const draft = state.metaDraft || { alias: acct.alias || '', monthlyFee: acct.monthlyFee ?? '', renewDate: acct.renewDate || '' };
  const metaBarHtml = state.editingMeta
    ? `
      <form class="meta-form" id="metaForm">
        <input type="text" id="metaAlias" class="field-input" maxlength="20" value="${esc(draft.alias)}" placeholder="备注（如 3人车）" />
        <div class="meta-form-row">
          <input type="number" id="metaFee" class="field-input" min="0" max="99999" step="0.01" value="${esc(draft.monthlyFee)}" placeholder="月费 ¥" />
          <input type="date" id="metaDate" class="field-input" value="${esc(draft.renewDate)}" title="到期/续费日期" />
          <button type="button" id="saveMetaBtn" class="mini-btn primary" ${state.loading ? 'disabled' : ''}>${state.loading ? '保存中…' : '保存'}</button>
          <button type="button" class="mini-btn" id="cancelMetaBtn">取消</button>
        </div>
      </form>
    `
    : `
      <div class="acct-subbar">
        <div class="acct-sub-left">
          <span class="acct-email muted num" title="${esc(acct.email)}">${esc(acct.email)}${acct.isActive ? '（当前）' : ''}</span>
          ${renderRenewBadge(acct)}
        </div>
        <button type="button" class="link-btn" id="editMetaBtn">${acct.alias || acct.renewDate || acct.monthlyFee != null ? '编辑' : '备注/到期'}</button>
      </div>
    `;

  root.innerHTML = `
    <div class="wrap">
      ${renderOverviewToolbar(accounts, syncedTime)}

      ${state.error ? `<div class="err-banner">${esc(state.error)}</div>` : ''}

      ${globalPending ? `<div class="weekly-activation-summary"><strong>全体额度重置已公告</strong><span>${globalPending} 个账户待激活，请分别登录使用一次</span></div>` : ''}
      ${overviewHtml}

      <div class="detail-toolbar">
        <div class="selector-block">
          <div class="pill-group narrow-only-pills">${acctTabsHtml}</div>
          ${acct.weeklyActivation ? `<div class="weekly-activation-selected">${renderWeeklyActivation(acct)}</div>` : ''}
          ${metaBarHtml}
        </div>
        <div class="pool-row">${poolTabsHtml}</div>
      </div>

      <div class="cards-grid">
        ${renderBucketCard(poolObj?.weekly, '周限额', estimatedAt)}
        ${renderBucketCard(poolObj?.fiveHour, '5 小时窗口')}
      </div>

      <div class="bottom-grid">
        ${renderSegments(poolObj)}
        ${renderHistory(poolObj)}
      </div>
    </div>
  `;

  bindEvents(acct);
}

// Keep complete rows in the desktop preview, even when a long amount wraps.
function fitDetailLists() {
  const grid = document.querySelector('.bottom-grid');
  if (!grid || !window.__QUOTA_SPLIT_NATIVE__) return;
  const wide = matchMedia('(min-width: 760px)').matches;
  const preview = wide && !state.overviewAccountsOpen && !state.overviewExtraOpen;
  const segments = document.getElementById('toggleSegmentsBtn');
  const history = document.getElementById('toggleHistoryBtn');
  for (const row of grid.querySelectorAll('[hidden].seg-row, [hidden].hist-row')) row.hidden = false;
  if (!wide) {
    segments.hidden = true;
    history.disabled = false;
    history.setAttribute('aria-expanded', String(state.historyOpen));
    history.querySelector('.hist-toggle-hint').textContent = state.historyOpen ? '收起' : '展开';
    return;
  }
  const bottom = innerHeight - parseFloat(getComputedStyle(grid.parentElement).paddingBottom);
  const overflowRows = section => {
    if (!preview) return [];
    const style = getComputedStyle(section);
    const edge = bottom - parseFloat(style.paddingBottom) - parseFloat(style.borderBottomWidth);
    return [...section.querySelectorAll('.seg-row, .hist-row')].filter(row =>
      row.getBoundingClientRect().bottom + window.scrollY > edge
    );
  };
  const lists = [
    [segments, state.segmentsOpen, overflowRows(grid.querySelector('.seg-section'))],
    [history, state.historyOpen, overflowRows(grid.querySelector('.hist-section'))],
  ];
  for (const [button, open, extra] of lists) {
    for (const row of extra) row.hidden = !open;
    if (button === segments) button.hidden = !extra.length;
    else button.disabled = !extra.length;
    button.setAttribute('aria-expanded', String(open || !extra.length));
    const hint = button === segments ? button : button.querySelector('.hist-toggle-hint');
    hint.textContent = open ? '收起' : `展开 ${extra.length} 条`;
  }
}

function bindEvents(acct) {
  fitDetailLists();
  if(state.report || state.error)app.notifyRendered?.({editing:state.editingMeta});
  const refreshBtn = document.getElementById('refreshBtn');
  if (refreshBtn) refreshBtn.onclick = () => void fetchLatest(true);
  document.querySelectorAll('[data-reset-link]').forEach(button => {
    button.onclick = () => openResetLink(button.dataset.resetLink);
  });
  document.querySelectorAll('[data-confirm-activation]').forEach(button => {
    button.onclick = () => void confirmWeeklyActivation(button.dataset.confirmActivation, button.dataset.activationId);
  });

  const overviewToggle = document.getElementById('toggleOverviewExtra');
  if (overviewToggle) overviewToggle.onclick = () => {
    state.overviewExtraOpen = !state.overviewExtraOpen;
    document.querySelectorAll('[data-overview-extra]').forEach(row => { row.hidden = !state.overviewExtraOpen; });
    const label = `${state.overviewExtraOpen ? '收起' : '展开'} Claude / GPT`;
    overviewToggle.setAttribute('aria-expanded', String(state.overviewExtraOpen));
    overviewToggle.setAttribute('aria-label', `${label} 额度`);
    fitDetailLists();
  };

  const accountsToggle = document.getElementById('toggleOverviewAccounts');
  if (accountsToggle) accountsToggle.onclick = () => {
    state.overviewAccountsOpen = !state.overviewAccountsOpen;
    const extraCards = document.querySelectorAll('[data-overview-more]');
    extraCards.forEach(card => { card.hidden = !state.overviewAccountsOpen; });
    accountsToggle.setAttribute('aria-label', `${state.overviewAccountsOpen ? '收起' : '展开'}更多账号（${extraCards.length}）`);
    accountsToggle.setAttribute('aria-expanded', String(state.overviewAccountsOpen));
    fitDetailLists();
  };

  document.querySelectorAll('[data-email]').forEach(el => {
    el.onclick = () => {
      state.followActiveAccount = false;
      state.selectedEmail = el.getAttribute('data-email') || '';
      state.segmentsOpen = state.historyOpen = false;
      state.selectedPool = '';
      state.editingMeta = false;
      state.metaDraft = null;
      render();
    };
  });
  document.querySelectorAll('.ov-card').forEach(card => {
    card.onclick = event => {
      if (!event.target.closest('button')) card.querySelector('.ov-card-select').click();
    };
  });

  document.querySelectorAll('[data-pool]').forEach(el => {
    el.onclick = () => {
      state.selectedPool = el.getAttribute('data-pool') || '';
      state.segmentsOpen = state.historyOpen = false;
      render();
    };
  });

  document.querySelectorAll('[data-seg]').forEach(el => {
    el.onclick = () => {
      state.segWindow = el.getAttribute('data-seg') || '5h';
      state.segmentsOpen = false;
      render();
    };
  });

  const segBtn = document.getElementById('toggleSegmentsBtn');
  if (segBtn) segBtn.onclick = () => {
    state.segmentsOpen = !state.segmentsOpen;
    fitDetailLists();
  };
  const histBtn = document.getElementById('toggleHistoryBtn');
  if (histBtn) {
    histBtn.onclick = () => {
      state.historyOpen = !state.historyOpen;
      render();
    };
  }

  const editBtn = document.getElementById('editMetaBtn');
  if (editBtn) {
    editBtn.onclick = () => {
      state.metaDraft = { alias: acct.alias || '', monthlyFee: acct.monthlyFee ?? '', renewDate: acct.renewDate || '' };
      state.editingMeta = true;
      render();
      const inp = document.getElementById('metaAlias');
      if (inp) inp.focus();
    };
  }

  const cancelBtn = document.getElementById('cancelMetaBtn');
  if (cancelBtn) {
    cancelBtn.onclick = () => {
      state.editingMeta = false;
      state.metaDraft = null;
      render();
    };
  }

  const metaForm = document.getElementById('metaForm');
  if (metaForm && acct) {
    const readDraft = () => ({
      alias: document.getElementById('metaAlias')?.value || '',
      monthlyFee: document.getElementById('metaFee')?.value || '',
      renewDate: document.getElementById('metaDate')?.value || ''
    });
    metaForm.oninput = () => { state.metaDraft = readDraft(); };
    const submitMeta = async e => {
      e.preventDefault();
      if (state.loading || !metaForm.reportValidity()) return;
      state.metaDraft = readDraft();
      const { alias, monthlyFee, renewDate } = state.metaDraft;
      await saveMeta(acct.email, alias.trim(), monthlyFee === '' ? null : Number(monthlyFee), renewDate);
    };
    // Sandboxed native panels disallow HTML form submissions. Use the tool bridge
    // directly for both click and Enter, without granting form-navigation access.
    document.getElementById('saveMetaBtn').onclick = submitMeta;
    metaForm.onsubmit = submitMeta;
    metaForm.onkeydown = e => {
      if (e.key === 'Enter' && !e.isComposing && e.target.tagName === 'INPUT') void submitMeta(e);
    };
  }
}

const app = window.__QUOTA_SPLIT_NATIVE__
  ? createNativeTransport(window.__QUOTA_SPLIT_NATIVE__)
  : new App({ name: manifest.name, version: manifest.version }, {});

async function fetchLatest(manual = false) {
  if (state.loading) return;
  state.loading = true;
  state.error = '';
  render();
  try {
    const res = await app.callServerTool({ name: 'refresh_quota_snapshot', arguments: {
      refreshReset: manual, showNotice: state.visible && !window.__QUOTA_SPLIT_NATIVE__
    } });
    if (res?.structuredContent) {
      state.report = res.structuredContent;
      if (state.visible && state.report.publicResetNotice) showResetNotice(state.report.publicResetNotice);
    }
  } catch (err) {
    state.error = `刷新失败：${err instanceof Error ? err.message : String(err)}`;
  } finally {
    state.loading = false;
    render();
  }
}

async function saveMeta(email, alias, monthlyFee, renewDate) {
  state.loading = true;
  state.error = '';
  render();
  try {
    const res = await app.callServerTool({
      name: 'set_account_meta',
      arguments: { email, alias, monthlyFee, renewDate }
    });
    if (res?.isError || !res?.structuredContent) throw new Error(res?.content?.find(c => c.type === 'text')?.text || '未收到保存成功确认');
    state.report = res.structuredContent;
    state.editingMeta = false;
    state.metaDraft = null;
  } catch (err) {
    state.error = `保存失败：${err instanceof Error ? err.message : String(err)}`;
  } finally {
    state.loading = false;
    render();
  }
}

async function confirmWeeklyActivation(email, id) {
  if (state.loading) return;
  const restoreFocus = document.activeElement?.dataset.confirmActivation === email;
  state.loading = true;
  state.error = '';
  render();
  try {
    const result = await app.callServerTool({ name: 'confirm_weekly_activation', arguments: { email, id } });
    if (result?.isError || !result?.structuredContent) throw new Error(result?.content?.find(item => item.type === 'text')?.text || '本机额度服务未返回确认');
    state.report = result.structuredContent;
    const estimates = state.report.accounts.find(account => account.email === email)?.weeklyEstimates || [];
    if (state.selectedEmail === email && estimates.length && !estimates.some(item => item.pool === state.selectedPool)) {
      state.selectedPool = estimates[0].pool;
    }
  } catch (error) {
    state.error = `确认激活失败：${error instanceof Error ? error.message : String(error)}`;
  } finally {
    state.loading = false;
    render();
    if (restoreFocus) {
      [...document.querySelectorAll('[data-confirm-activation], [data-email]')].find(button =>
        (button.dataset.confirmActivation === email || button.dataset.email === email) && button.getClientRects().length
      )?.focus({ preventScroll: true });
    }
  }
}

app.ontoolinput = () => {
  if (!state.editingMeta) state.followActiveAccount = true;
  if (!state.report) {
    state.loading = true;
    render();
  }
};

app.ontoolresult = result => {
  state.loading = false;
  state.error = '';
  if (result?.structuredContent) {
    state.report = result.structuredContent;
  }
  render();
};

app.onhostcontextchanged = ctx => {
  if (ctx?.theme) applyPanelTheme(ctx.theme);
};

app.onvisibilitychanged = visible => {
  const opening = visible && !state.visible;
  state.visible = visible;
  if (visible) updateResetCountdowns();
  if (opening && !state.editingMeta) {
    state.overviewAccountsOpen = false;
    if (window.__QUOTA_SPLIT_NATIVE__) {
      state.overviewExtraOpen = state.segmentsOpen = state.historyOpen = false;
      window.scrollTo(0, 0);
    }
    state.followActiveAccount = true;
    render();
    // Refresh the login identity even when the cached quota report is recent.
    void fetchLatest();
  }
};

async function init() {
  render();
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyPanelTheme(ctx.theme);

  // The official host caches panels by hiding their iframe; this does not emit
  // document.visibilitychange. Intersection observes the embedding iframe too.
  if (!window.__QUOTA_SPLIT_NATIVE__) {
    const visibilityObserver = new IntersectionObserver(([entry]) => {
      app.onvisibilitychanged(entry.isIntersecting);
    });
    visibilityObserver.observe(document.documentElement);
  }

  if(window.__QUOTA_SPLIT_NATIVE__) {
    window.addEventListener('resize', fitDetailLists);
    void document.fonts.ready.then(fitDetailLists);
    if(!state.report)void fetchLatest();
  } else setTimeout(() => {
    if (!state.report && !state.loading) {
      void fetchLatest();
    }
  }, 350);

  setInterval(() => {
    updateResetCountdowns();
    if (state.visible && !state.loading && !state.editingMeta) void fetchLatest();
  }, 60_000);
  setInterval(() => {
    if (!state.visible || state.loading || state.editingMeta || !state.report) return;
    const now = Date.now();
    const since = state.report.generatedAtMs;
    const crossed = at => at > since && at <= now;
    const expired = state.report.accounts.some(account => account.isManaged &&
      (account.pools.some(({ weekly }) => crossed(weekly?.resetTimeMs)) ||
        account.weeklyEstimates?.some(estimate => crossed(estimate.resetTimeMs))));
    if (expired) {
      updateResetCountdowns();
      void fetchLatest();
    }
  }, 15_000);
}

void init();
