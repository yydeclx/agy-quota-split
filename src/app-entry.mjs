import { App } from '@modelcontextprotocol/ext-apps';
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
  overviewExtraOpen: false,
  overviewAccountsOpen: false,
  loading: false,
  error: ''
};

function fmtTokens(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return '0';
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

function fmtResetCountdown(resetTimeMs, nowMs = Date.now()) {
  if (!Number.isFinite(resetTimeMs) || resetTimeMs <= 0) return '重置时间尚未提供';
  const remainingMs = resetTimeMs - nowMs;
  if (remainingMs <= 0) return '已到重置时间';
  const minutes = Math.max(1, Math.floor(remainingMs / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  return days > 0
    ? `${days}天${hours}小时后重置`
    : `${hours}小时${minutes % 60}分后重置`;
}

function updateResetCountdowns() {
  const nowMs = Date.now();
  document.querySelectorAll('time.ov-reset').forEach(el => {
    el.textContent = fmtResetCountdown(Date.parse(el.dateTime), nowMs);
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
  const title = `最近采样：${fmtTime(sampledAt, true)}；填色表示已用，空白表示剩余。蓝色按本机活动归因，橙色按空窗或并发模型估算，斜纹为未归因；多人同时使用无法精确拆分。`;
  return { stale, title };
}

function barAttributes(item, parts) {
  return `role="meter" aria-label="额度已用" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${(parts.used * 100).toFixed(2)}" title="${esc(quotaStatus(item).title)}"`;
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
      const pools = a.pools || [];

      const poolRowsHtml = pools.length
        ? pools
            .map(p => {
              const w = p.weekly;
              const extraAttrs = /claude|gpt/i.test(p.poolLabel) ? `data-overview-extra${state.overviewExtraOpen ? '' : ' hidden'}` : '';
              const shortPool = p.poolLabel.includes('Claude') ? 'Claude / GPT' : p.poolLabel;
              if (!w) {
                return `
                  <div class="ov-pool-row" ${extraAttrs}>
                    <span class="ov-pool-name">${esc(shortPool)}</span>
                    <span class="muted tiny">暂无周限额采样</span>
                  </div>
                `;
              }
              const pace = calcWeeklyPace(w, nowMs);
              const remainPct = pace ? pace.remainPct : Math.max(0, Math.min(100, w.remainingFraction * 100));
              const parts = quotaBreakdown(w);
              const selfPct = parts.self * 100;
              const otherPct = parts.other * 100;
              const untrackedPct = parts.untracked * 100;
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
              const hasResetTime = Number.isFinite(w.resetTimeMs) && w.resetTimeMs > 0;
              const resetHtml = hasResetTime
                ? `<time class="ov-reset num" datetime="${new Date(w.resetTimeMs).toISOString()}" title="周额度重置：${esc(new Date(w.resetTimeMs).toLocaleString('zh-CN', { hour12: false }))}（本地时间）">${fmtResetCountdown(w.resetTimeMs)}</time>`
                : `<span class="ov-reset">重置时间尚未提供</span>`;
              return `
                <div class="ov-pool-item" ${extraAttrs}>
                  <div class="ov-pool-top">
                    <span class="ov-pool-name">${esc(shortPool)}</span>
                    ${resetHtml}
                    <div class="ov-pool-metrics num">
                      ${quotaStatus(w).stale ? '<span class="pace-pill is-neutral" title="这是该账号上次采样的额度，尚未获得新数据">上次采样</span>' : surgeBadge}
                      ${paceBadge}
                      <span class="ov-remain ${remainCls}">${remainPct.toFixed(1)}%</span>
                    </div>
                  </div>
                  <div class="ov-bar-track" ${barAttributes(w, parts)}>
                    <div class="seg-self" style="width:${selfPct}%"></div>
                    <div class="seg-other" style="width:${otherPct}%"></div>
                    ${untrackedPct > 0 ? `<div class="seg-untracked" style="width:${untrackedPct}%"></div>` : ''}
                    ${markerHtml}
                  </div>
                  <div class="ov-pool-sub num">
                    <span class="self-text">本人 -${selfPct.toFixed(1)}%</span>
                    <span class="other-text">他人 -${otherPct.toFixed(1)}%</span>
                  </div>
                </div>
              `;
            })
            .join('')
        : `<div class="muted tiny">暂无模型池采样</div>`;

      return `
        <button type="button" class="ov-card ${isSelected ? 'active' : ''}" ${index >= 3 ? `data-overview-more${state.overviewAccountsOpen ? '' : ' hidden'}` : ''} data-email="${esc(a.email)}" title="${esc(a.email)}">
          <div class="ov-card-head">
            <div class="ov-card-title-wrap">
              ${liveDot}
              <span class="ov-card-title">${esc(label)}</span>
              ${activeTag}
            </div>
            ${renewHtml}
          </div>
          <div class="ov-pools">${poolRowsHtml}</div>
        </button>
      `;
    })
    .join('');

  return `
    <div class="overview-section">
      <div class="overview-head">
        <span class="section-label">多账号周限额总览</span>
        <div class="overview-actions" role="group" aria-label="总览显示选项">
          ${accounts.length > 3 ? `<button type="button" class="overview-toggle" id="toggleOverviewAccounts" aria-expanded="${state.overviewAccountsOpen}" aria-controls="quotaOverviewGrid" aria-label="${state.overviewAccountsOpen ? '收起' : '展开'}更多账号（${accounts.length - 3}）">
            <span>更多账号</span><span class="overview-count">${accounts.length - 3}</span>
            <svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true"><path d="m4 6 4 4 4-4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>` : ''}
          <button type="button" class="overview-toggle" id="toggleOverviewExtra" aria-expanded="${state.overviewExtraOpen}" aria-controls="quotaOverviewGrid" aria-label="${state.overviewExtraOpen ? '收起' : '展开'} Claude / GPT 额度">
            <span>Claude / GPT</span>
            <svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true"><path d="m4 6 4 4 4-4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
        </div>
      </div>
      <div class="overview-grid" id="quotaOverviewGrid" style="--account-columns:${Math.min(3, accounts.length)}">${cardsHtml}</div>
    </div>
  `;
}

function renderBucketCard(item, title) {
  const isWeekly = title.includes('周') || item?.window === 'weekly';
  const kindCls = isWeekly ? 'card-weekly' : 'card-5h';
  const periodPill = isWeekly
    ? `<span class="period-pill is-7d">7D</span>`
    : `<span class="period-pill is-5h">5H</span>`;

  if (!item) {
    return `
      <div class="card ${kindCls}">
        <div class="row">
          <div class="row-left">${periodPill}<span class="card-title">${esc(title)}</span></div>
          <span class="muted tiny">暂无采样</span>
        </div>
      </div>
    `;
  }

  const remainPct = Math.max(0, Math.min(100, item.remainingFraction * 100));
  const parts = quotaBreakdown(item);
  const selfPct = parts.self * 100;
  const otherPct = parts.other * 100;
  const untrackedPct = parts.untracked * 100;
  const hasUnknown = parts.unknown > 1e-12;
  const hasMidCycle = untrackedPct > 1e-10;
  const untrackedLabel = hasUnknown ? '未归因消耗' : '追踪前耗';
  const resetStr = fmtTime(item.resetTimeMs, isWeekly);
  const remainCls = remainPct < 15 ? 'danger-text' : remainPct < 30 ? 'warn-text' : '';
  const localBrief = Number.isFinite(item.cycleLocalRequests) ? `${item.cycleLocalRequests}次 / ${Number.isFinite(item.cycleLocalTokens) ? fmtTokens(item.cycleLocalTokens) : '未知 Token'}` : '暂无本机计数';

  const badges = [];
  if (item.isExpired) badges.push(`<span class="tag tag-warn">已过期</span>`);
  else if (quotaStatus(item).stale) badges.push(`<span class="tag" title="${esc(quotaStatus(item).title)}">上次采样 ${fmtTime(item.sampledAtMs || item.lastAtMs, true)}</span>`);
  if (item.hasSurgeAlert) badges.push(`<span class="tag tag-danger" title="检测到空窗期车友短时间高消耗">猛刷</span>`);
  if (item.hasConcurrentSplit) badges.push(`<span class="tag tag-info" title="活跃段出现异常大额掉落，已估算拆分疑似车友并发消耗">疑似并发</span>`);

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
          <div class="pace-val-row">
            <span class="pace-v num ${remainCls}">${remainPct.toFixed(1)}%</span>
            <span class="pace-sub num muted">${esc(localBrief)}</span>
          </div>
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
          <span class="pace-v num ${remainCls}">${remainPct.toFixed(1)}%</span>
        </div>
        <div class="pace-divider"></div>
        <div class="pace-col">
          <span class="pace-k">${isWeekly ? '本周已用' : '本窗口已用'}</span>
          <span class="pace-v num">${(100 - remainPct).toFixed(1)}%</span>
        </div>
      </div>
    `;

  let estBox = '';
  if (hasMidCycle && item.estimatedSelfFraction != null) {
    const estSelf = (item.estimatedSelfFraction * 100).toFixed(1);
    const estOther = (item.estimatedOtherFraction * 100).toFixed(1);
    estBox = `
      <div class="est-box">
        <span class="est-label">全周期推算</span>
        <span class="num">本人约 <strong class="self-text">-${estSelf}%</strong></span>
        <span class="sep">/</span>
        <span class="num">他人约 <strong class="other-text">-${estOther}%</strong></span>
      </div>
    `;
  } else if (hasMidCycle) {
    estBox = `
      <div class="est-box muted">
        ${hasUnknown ? '采样或本机计数不足，部分消耗无法区分本人和他人' : `首次采样前已有 ${untrackedPct.toFixed(1)}% 消耗，无法全部归因`}
      </div>
    `;
  }

  const headerRight = `<span class="reset-chip num muted">${Number.isFinite(item.resetTimeMs) ? `重置 ${esc(resetStr)}` : '重置时间尚未提供'}</span>`;

  const metricsHtml = !isWeekly
    ? `
      <div class="metrics-grid h5-metrics ${hasMidCycle ? 'cols-3' : 'cols-2'}">
        <div class="metric-cell">
          <span class="metric-k"><span class="dot self"></span>本人归因</span>
          <span class="metric-v num self-text">-${selfPct.toFixed(1)}%</span>
          <span class="metric-sub num muted">${esc(localBrief)}</span>
        </div>
        <div class="metric-cell">
          <span class="metric-k"><span class="dot other"></span>他人消耗</span>
          <span class="metric-v num other-text">-${otherPct.toFixed(1)}%</span>
          <span class="metric-sub muted">空窗归因</span>
        </div>
        ${hasMidCycle ? `<div class="metric-cell">
          <span class="metric-k"><span class="dot untracked"></span>${untrackedLabel}</span>
          <span class="metric-v num muted">${untrackedPct.toFixed(1)}%</span>
          <span class="metric-sub muted">${hasUnknown ? '含采样缺口或计数异常' : '首次采样前已用'}</span>
        </div>` : ''}
      </div>
    `
    : hasMidCycle
    ? `
      <div class="metrics-grid cols-3">
        <div class="metric-cell">
          <span class="metric-k"><span class="dot self"></span>本人归因</span>
          <span class="metric-v num self-text">-${selfPct.toFixed(1)}%</span>
        </div>
        <div class="metric-cell">
          <span class="metric-k"><span class="dot other"></span>他人消耗</span>
          <span class="metric-v num other-text">-${otherPct.toFixed(1)}%</span>
        </div>
        <div class="metric-cell">
          <span class="metric-k"><span class="dot untracked"></span>${untrackedLabel}</span>
          <span class="metric-v num muted">${untrackedPct.toFixed(1)}%</span>
        </div>
      </div>
    `
    : `
      <div class="metrics-grid cols-2">
        <div class="metric-cell">
          <div class="metric-top">
            <span class="metric-k"><span class="dot self"></span>本人归因</span>
            <span class="metric-sub num muted">${esc(localBrief)}</span>
          </div>
          <span class="metric-v num self-text">-${selfPct.toFixed(1)}%</span>
        </div>
        <div class="metric-cell">
          <div class="metric-top">
            <span class="metric-k"><span class="dot other"></span>他人消耗</span>
            <span class="metric-sub num muted">空窗归因</span>
          </div>
          <span class="metric-v num other-text">-${otherPct.toFixed(1)}%</span>
        </div>
      </div>
    `;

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
        <div class="seg-bar" ${barAttributes(item, parts)}>
          <div class="seg-self" style="width:${selfPct}%"></div>
          <div class="seg-other" style="width:${otherPct}%"></div>
          ${untrackedPct > 0 ? `<div class="seg-untracked" style="width:${untrackedPct}%"></div>` : ''}
        </div>
        ${timeMarkerHtml}
      </div>

      ${metricsHtml}
      ${estBox}
    </div>
  `;
}

function renderSegments(poolObj) {
  const source = state.segWindow === 'weekly' ? poolObj?.weekly : poolObj?.fiveHour;
  const fallback = state.segWindow === 'weekly' ? poolObj?.fiveHour : poolObj?.weekly;
  const activeItem = source || fallback;
  const segs = activeItem?.recentSegments || [];

  const segRows = segs.length
    ? segs
        .map(s => {
          const isSelf = s.kind === 'self';
          const isUnknown = s.kind === 'unknown';
          const rangeStr = `${fmtTime(s.startMs)} - ${fmtTime(s.endMs)}`;
          const detail = isUnknown ? '计数缺失、回退或不一致' : isSelf ? `${s.requests} 次 (${fmtTokens(s.tokens)})` : '0 次请求';
          const flagHtml = s.surge
            ? `<span class="tag tag-danger">猛刷</span>`
            : s.concurrent
              ? `<span class="tag tag-info" title="已自动将约 -${((s.otherSplitFraction || 0) * 100).toFixed(1)}% 归入他人并发消耗">并发</span>`
              : '';
          return `
            <div class="seg-row ${s.surge ? 'is-surge' : ''}">
              <div class="seg-left">
                <span class="seg-badge ${isUnknown ? 'muted' : isSelf ? 'is-self' : 'is-other'}">${isUnknown ? '未知' : isSelf ? '本人' : '他人'}</span>
                ${flagHtml}
                <span class="num muted">${esc(rangeStr)}</span>
              </div>
              <div class="seg-right num">
                <span class="muted">${esc(detail)}</span>
                <span class="seg-delta ${isUnknown ? 'muted' : isSelf ? 'self-text' : 'other-text'}">-${(s.deltaFraction * 100).toFixed(2)}%</span>
              </div>
            </div>
          `;
        })
        .join('')
    : `<div class="empty-seg muted">暂无新的分段记录，随着对话与挂机空窗会自动归档</div>`;

  return `
    <div class="seg-section">
      <div class="row">
        <span class="section-label">断续分段明细</span>
        <div class="mini-tabs">
          <button type="button" class="mini-tab ${state.segWindow === '5h' ? 'active' : ''}" data-seg="5h">5 小时</button>
          <button type="button" class="mini-tab ${state.segWindow === 'weekly' ? 'active' : ''}" data-seg="weekly">周限额</button>
        </div>
      </div>
      <div class="seg-list">${segRows}</div>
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
        const selfVal = w.estimatedSelfFraction != null ? w.estimatedSelfFraction : w.selfFraction;
        const otherVal = w.estimatedOtherFraction != null ? w.estimatedOtherFraction : w.otherFraction;
        const isEst = w.untrackedInitialFraction >= 0.005 && w.estimatedSelfFraction != null;
        return `
          <div class="hist-row num">
            <div class="hist-left">
              <span class="strong">${esc(span)}</span>
              ${w.hasSurgeAlert ? '<span class="tag tag-danger">猛刷</span>' : ''}
            </div>
            <div class="hist-right">
              <span class="self-text">本人 ${isEst ? '~' : ''}-${(selfVal * 100).toFixed(1)}%</span>
              <span class="sep">/</span>
              <span class="other-text">他人 ${isEst ? '~' : ''}-${(otherVal * 100).toFixed(1)}%</span>
              <span class="muted">(${w.cycleLocalRequests}次)</span>
              ${(w.unknownFraction || 0) > 0.00001 ? `<span class="muted">归因未知 ${(w.unknownFraction * 100).toFixed(1)}%</span>` : ''}
            </div>
          </div>
        `;
      })
      .join('')}</div>`;
  }

  return `
    <div class="hist-section ${state.historyOpen ? 'is-open' : ''}">
      <button type="button" class="hist-toggle" id="toggleHistoryBtn">
        <span class="hist-title">历史周账单（${esc(countText)}）</span>
        <span class="hist-toggle-hint muted">${state.historyOpen ? '收起' : '展开'}</span>
      </button>
      <div class="hist-body">${listHtml}</div>
    </div>
  `;
}

function render() {
  const root = document.getElementById('root');
  if (!root) return;

  if (!state.report) {
    root.innerHTML = `
      <div class="wrap">
        <div class="header">
          <span class="muted tiny">自动归档</span>
          <button type="button" class="btn" id="refreshBtn" ${state.loading ? 'disabled' : ''}>${state.loading ? '同步中' : '刷新'}</button>
        </div>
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
        <div class="header">
          <span class="muted tiny">自动归档</span>
          <button type="button" class="btn" id="refreshBtn">刷新</button>
        </div>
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
  const pools = acct.pools || [];
  if (!pools.some(p => p.pool === state.selectedPool)) {
    state.selectedPool = pools[0]?.pool || '';
  }
  const poolObj = pools.find(p => p.pool === state.selectedPool) || pools[0];

  const acctTabsHtml = accounts
    .map(a => {
      const label = acctDisplayName(a);
      const liveDot = a.isActive ? `<span class="live-dot" title="当前登录账号"></span>` : '';
      const dueDot = a.daysToRenew != null && a.daysToRenew <= 3 ? `<span class="due-dot" title="临近续费"></span>` : '';
      return `<button type="button" class="pill ${a.email === acct.email ? 'active' : ''}" data-email="${esc(a.email)}" title="${esc(a.email)}">${liveDot}<span>${esc(label)}</span>${dueDot}</button>`;
    })
    .join('');

  const poolTabsHtml = pools
    .map(p => `<button type="button" class="pool-tab ${p.pool === poolObj?.pool ? 'active' : ''}" data-pool="${esc(p.pool)}">${esc(p.poolLabel)}</button>`)
    .join('');

  const nowMs = state.report.generatedAtMs || Date.now();
  const syncedTime = fmtTime(nowMs);
  const overviewHtml = renderOverviewStrip(accounts, acct.email, nowMs);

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
      <div class="header">
        <div class="brand">
          <div class="muted num tiny">自动归档 | 更新 ${esc(syncedTime)}</div>
        </div>
        <button type="button" class="btn" id="refreshBtn" ${state.loading ? 'disabled' : ''}>${state.loading ? '同步中' : '刷新'}</button>
      </div>

      ${state.error ? `<div class="err-banner">${esc(state.error)}</div>` : ''}

      ${overviewHtml}

      <div class="detail-toolbar">
        <div class="selector-block">
          <div class="pill-group narrow-only-pills">${acctTabsHtml}</div>
          ${metaBarHtml}
        </div>
        <div class="pool-row">${poolTabsHtml}</div>
      </div>

      <div class="cards-grid">
        ${renderBucketCard(poolObj?.weekly, '周限额')}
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

function bindEvents(acct) {
  if(state.report || state.error)app.notifyRendered?.({editing:state.editingMeta});
  const refreshBtn = document.getElementById('refreshBtn');
  if (refreshBtn) refreshBtn.onclick = () => void fetchLatest();

  const overviewToggle = document.getElementById('toggleOverviewExtra');
  if (overviewToggle) overviewToggle.onclick = () => {
    state.overviewExtraOpen = !state.overviewExtraOpen;
    document.querySelectorAll('[data-overview-extra]').forEach(row => { row.hidden = !state.overviewExtraOpen; });
    const label = `${state.overviewExtraOpen ? '收起' : '展开'} Claude / GPT`;
    overviewToggle.setAttribute('aria-expanded', String(state.overviewExtraOpen));
    overviewToggle.setAttribute('aria-label', `${label} 额度`);
  };

  const accountsToggle = document.getElementById('toggleOverviewAccounts');
  if (accountsToggle) accountsToggle.onclick = () => {
    state.overviewAccountsOpen = !state.overviewAccountsOpen;
    const extraCards = document.querySelectorAll('[data-overview-more]');
    extraCards.forEach(card => { card.hidden = !state.overviewAccountsOpen; });
    accountsToggle.setAttribute('aria-label', `${state.overviewAccountsOpen ? '收起' : '展开'}更多账号（${extraCards.length}）`);
    accountsToggle.setAttribute('aria-expanded', String(state.overviewAccountsOpen));
  };

  document.querySelectorAll('[data-email]').forEach(el => {
    el.onclick = () => {
      state.followActiveAccount = false;
      state.selectedEmail = el.getAttribute('data-email') || '';
      state.selectedPool = '';
      state.editingMeta = false;
      state.metaDraft = null;
      render();
    };
  });

  document.querySelectorAll('[data-pool]').forEach(el => {
    el.onclick = () => {
      state.selectedPool = el.getAttribute('data-pool') || '';
      render();
    };
  });

  document.querySelectorAll('[data-seg]').forEach(el => {
    el.onclick = () => {
      state.segWindow = el.getAttribute('data-seg') || '5h';
      render();
    };
  });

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
  : new App({ name: 'agy-quota-split', version: '1.4.2' }, {});

async function fetchLatest() {
  if (state.loading) return;
  state.loading = true;
  state.error = '';
  render();
  try {
    const res = await app.callServerTool({ name: 'refresh_quota_snapshot', arguments: {} });
    if (res?.structuredContent) {
      state.report = res.structuredContent;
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
}

void init();
