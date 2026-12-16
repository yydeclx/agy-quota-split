// Public previews use ONLY synthetic fixtures. No imports from the data engine,
// no account files, no live CDP session and no real ledger are used here.
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join,dirname} from 'node:path';
const root=join(dirname(fileURLToPath(import.meta.url)),'..');
const now=Date.UTC(2026,10,30,12,0);
const minute = 60_000, hour = 60 * minute, day = 24 * hour;
const weeklyReset = now + 5 * day + 3 * hour;

function quota(window, resetTimeMs, sampledAtMs, {
  self = 0, concurrent = 0, idle = 0, initial = 0, unknown = 0, requests = 0, tokens = 0
}) {
  const other = concurrent + idle;
  const used = self + other + initial + unknown;
  return {
    window, remainingFraction: 1 - used, totalUsedFraction: used,
    selfFraction: self, concurrentSplitOther: concurrent, idleOtherFraction: idle, otherFraction: other,
    untrackedInitialFraction: initial, unknownFraction: unknown,
    resetTimeMs, cycleStartMs: resetTimeMs - (window === 'weekly' ? 7 * day : 5 * hour),
    lastAtMs: sampledAtMs, sampledAtMs, isExpired: resetTimeMs <= now,
    hasSurgeAlert: false, hasConcurrentSplit: concurrent > 0,
    cycleLocalRequests: requests, cycleLocalTokens: tokens,
    estimatedSelfFraction: null, estimatedOtherFraction: null, recentSegments: []
  };
}

function previousWeek(weeksAgo, usage) {
  const reset = weeklyReset - weeksAgo * 7 * day;
  return quota('weekly', reset, reset - minute, usage);
}

function account(index, gemini, claude, sampledAt = now) {
  const weekly = quota('weekly', weeklyReset, sampledAt, { ...gemini, requests: 326, tokens: 58_200_000 });
  const fiveHour = quota('5h', now + 2 * hour + 18 * minute, sampledAt,
    { self: .11, concurrent: .025, idle: .045, requests: 56, tokens: 8_400_000 });
  const ago = minutes => sampledAt - minutes * minute;
  // In a concurrent segment deltaFraction is the local share only.
  fiveHour.recentSegments = [
    { kind: 'self', startMs: ago(35), endMs: ago(4), deltaFraction: .06, requests: 34, tokens: 5_100_000,
      concurrent: true, otherSplitFraction: fiveHour.concurrentSplitOther },
    { kind: 'other', startMs: ago(50), endMs: ago(35), deltaFraction: fiveHour.idleOtherFraction, requests: 0, tokens: 0 },
    { kind: 'self', startMs: ago(80), endMs: ago(50), deltaFraction: .05, requests: 22, tokens: 3_300_000 }
  ];
  return {
    email: `demo-${index}@example.invalid`, alias: `演示账号 ${String.fromCharCode(64 + index)}`,
    monthlyFee: [99, 69, 49, 39][index - 1], renewDate: '2026-12-20', daysToRenew: 20,
    isActive: index === 1, lastAtMs: sampledAt,
    pools: [
      { pool: 'gemini', poolLabel: 'Gemini', weekly, fiveHour, previousWeeklies: [
        previousWeek(1, { self: .42, concurrent: .12, idle: .24, initial: .1, requests: 580, tokens: 89_400_000 }),
        previousWeek(2, { self: .31, concurrent: .14, idle: .26, unknown: .05, requests: 462, tokens: 67_900_000 })
      ] },
      { pool: 'claude', poolLabel: 'Claude / GPT',
        weekly: quota('weekly', now + 3 * day + 8 * hour, sampledAt, { ...claude, requests: 47, tokens: 6_300_000 }),
        fiveHour: quota('5h', now + 4 * hour, sampledAt, {}), previousWeeklies: [] }
    ]
  };
}

const accounts = [
  account(1, { self: .16, concurrent: .044, idle: .072 }, { self: .05, concurrent: .02, idle: .03 }),
  account(2, { self: .18, concurrent: .07, idle: .15, initial: .06 }, { self: .07, concurrent: .04, idle: .06 }),
  // Both pools must be stale for the built-in account stripes, even with Claude / GPT expanded.
  account(3, { self: .28, concurrent: .12, idle: .20, unknown: .08 }, { self: .15, concurrent: .09, idle: .14 }, now - 45 * minute),
  account(4, { self: .17, concurrent: .08, idle: .14 }, { self: .02, concurrent: .01, idle: .02 })
];
const report = {
  generatedAtMs: now, activeEmail: accounts[0].email, accounts,
  publicReset: {
    state: 'fresh', checkedAt: now - minute, scheduled: null, watch: null,
    latest: { type: 'reset', scope: 'Gemini · 演示数据', at: weeklyReset - 7 * day, text: '合成示例，不代表真实公告' }
  }
};
const html=readFileSync(join(root,'dist/app.html'),'utf8');
const out=join(root,'.preview');mkdirSync(out,{recursive:true});
for(const theme of ['light','dark']){
  const config={nonce:'public-synthetic-demo',theme,initialReport:report};
  const bootstrap=`<script>
  const RealDate=Date;globalThis.Date=class extends RealDate{constructor(...a){super(...(a.length?a:[${now}]))}static now(){return ${now}}};
  window.__QUOTA_SPLIT_NATIVE__=${JSON.stringify(config).replace(/</g,'\\u003c')};
  window.addEventListener('message',event=>{const m=event.data;if(event.source!==window||m?.channel!=='quota-split-native'||m.nonce!=='public-synthetic-demo'||!m.id)return;
    if(m.method==='set_account_meta'){const a=window.__QUOTA_SPLIT_NATIVE__.initialReport.accounts.find(a=>a.email===m.args.email);if(a)Object.assign(a,{alias:m.args.alias,monthlyFee:m.args.monthlyFee,renewDate:m.args.renewDate});}
    if(['refresh_quota_snapshot','set_account_meta'].includes(m.method))window.postMessage({channel:m.channel,nonce:m.nonce,id:m.id,result:{structuredContent:window.__QUOTA_SPLIT_NATIVE__.initialReport}},'*');
  });
  document.addEventListener('DOMContentLoaded',()=>{document.querySelector('#toggleOverviewExtra')?.click()});
  </script>
  <style>*,*::before,*::after{transition:none!important;animation:none!important}</style>`;
  writeFileSync(join(out,`dashboard-${theme}.html`),html.replace('<head>','<head>'+bootstrap));
}
console.log('Created two synthetic demo pages in .preview/. No real account data was read.');
