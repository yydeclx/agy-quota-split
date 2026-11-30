// Public previews use ONLY synthetic fixtures. No imports from the data engine,
// no account files, no live CDP session and no real ledger are used here.
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join,dirname} from 'node:path';
const root=join(dirname(fileURLToPath(import.meta.url)),'..');
const now=Date.UTC(2026,10,30,12,0);
const hour=3600000,day=24*hour;
function quota(window,remaining,self,other,initial=0,reset=null){
  return {window,remainingFraction:remaining,totalUsedFraction:1-remaining,
    selfFraction:self,otherFraction:other,untrackedInitialFraction:initial,
    unknownFraction:Math.max(0,1-remaining-self-other-initial),
    resetTimeMs:reset,cycleStartMs:reset?reset-(window==='weekly'?7*day:5*hour):null,
    lastAtMs:now,sampledAtMs:now,isExpired:false,hasSurgeAlert:false,hasConcurrentSplit:false,
    cycleLocalRequests:window==='weekly'?326:56,cycleLocalTokens:window==='weekly'?58200000:8400000,
    estimatedSelfFraction:null,estimatedOtherFraction:null,recentSegments:[]};
}
function account(index,geminiRemaining,claudeRemaining,active=false){
  const weekly=quota('weekly',geminiRemaining,.18,.066,Math.max(0,1-geminiRemaining-.246),now+5*day+3*hour);
  if(index!==1){weekly.selfFraction=.08;weekly.otherFraction=(1-geminiRemaining)*.5;weekly.untrackedInitialFraction=1-geminiRemaining-weekly.selfFraction-weekly.otherFraction;weekly.unknownFraction=0;}
  const fiveHour=quota('5h',.86,.11,.03,0,now+2*hour+18*60000);
  fiveHour.recentSegments=[
    {kind:'self',startMs:now-35*60000,endMs:now-4*60000,deltaFraction:.06,requests:34,tokens:5100000},
    {kind:'other',startMs:now-50*60000,endMs:now-35*60000,deltaFraction:.03,requests:0,tokens:0},
    {kind:'self',startMs:now-80*60000,endMs:now-50*60000,deltaFraction:.05,requests:22,tokens:3300000}
  ];
  return {email:`demo-${index}@example.invalid`,alias:`演示账号 ${String.fromCharCode(64+index)}`,
    monthlyFee:[99,69,49,39][index-1],renewDate:'2026-12-20',daysToRenew:20,isActive:active,lastAtMs:now,
    pools:[{pool:'gemini',poolLabel:'Gemini',weekly,fiveHour,previousWeeklies:[
      {cycleStartMs:now-9*day,resetTimeMs:now-2*day,remainingFraction:.12,selfFraction:.42,otherFraction:.36,untrackedInitialFraction:.1,unknownFraction:0,cycleLocalRequests:580},
      {cycleStartMs:now-16*day,resetTimeMs:now-9*day,remainingFraction:.24,selfFraction:.31,otherFraction:.4,untrackedInitialFraction:.05,unknownFraction:0,cycleLocalRequests:462}
    ]},
    {pool:'claude',poolLabel:'Claude / GPT',weekly:quota('weekly',claudeRemaining,0,1-claudeRemaining,0,claudeRemaining===1?null:now+3*day+8*hour),fiveHour:quota('5h',1,0,0),previousWeeklies:[]}]};
}
const report={generatedAtMs:now,activeEmail:'demo-1@example.invalid',accounts:[account(1,.724,1,true),account(2,.54,.83),account(3,.32,.62),account(4,.61,.95)]};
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
  <style>*,*::before,*::after{transition:none!important;animation:none!important}.panel-heading::after{content:'演示数据 · 非真实账号';margin-left:auto;font-size:12px;font-weight:400;color:var(--quota-text-secondary);letter-spacing:.02em}body{margin:0}.panel-heading{padding-right:28px}</style>`;
  writeFileSync(join(out,`dashboard-${theme}.html`),html.replace('<head>','<head>'+bootstrap));
}
console.log('Created two synthetic demo pages in .preview/. No real account data was read.');
