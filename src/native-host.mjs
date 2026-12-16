import { readFileSync, mkdirSync, writeFileSync, statSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverTargets, connectCdp } from './native-cdp.mjs';
import { acquireNativeMutex } from './native-platform.mjs';
import { buildQuotaReport, setAccountMeta, defaultLedgerDataDir } from './engine.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const { version: VERSION } = JSON.parse(readFileSync(join(root, 'plugin.json'), 'utf8'));
const sourceStamp = () => ['src/native-ui.mjs', 'dist/app.html', 'assets/logo-toolbar.svg'].map(file => statSync(join(root, file)).mtimeMs).join(':');
export function nativeTool(method, args, ledgerDir, resetMonitor = null) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid arguments');
  if (method === 'confirm_weekly_activation') {
    if (!resetMonitor) throw new Error('周额度激活服务暂未启动');
    return { structuredContent: resetMonitor.confirmActivation(buildQuotaReport({ ledgerDir }), args) };
  }
  if (method === 'set_account_meta') {
    if (typeof args.email !== 'string' || !args.email.trim() || args.email.length>320) throw new Error('Invalid account');
    if (args.alias !== undefined && (typeof args.alias !== 'string' || args.alias.length>200)) throw new Error('Invalid alias');
    const result=setAccountMeta({ email:args.email, alias:args.alias, monthlyFee:args.monthlyFee, renewDate:args.renewDate, ledgerDir });
    if(result?.ok===false)throw new Error(typeof result.error==='string' && result.error ? result.error : 'Failed to save account metadata');
  } else if (method !== 'refresh_quota_snapshot') throw new Error('Unsupported quota action');
  return { structuredContent: buildQuotaReport({ ledgerDir }) };
}

export function startNativeIntegration({ ledgerDir=defaultLedgerDataDir(), temporary=false, resetMonitor=null }={}) {
  const connections=new Map();
  let acquiring=null, releaseMutex=null, stopping=null, inFlight=null;
  let everConnected=false, lastSeen=Date.now(), lastStatus='', lastMutexError='';
  function status(state, message='') {
    const stamp=JSON.stringify({state,message,connections:connections.size});
    if(stamp===lastStatus)return;lastStatus=stamp;
    try {mkdirSync(ledgerDir,{recursive:true});writeFileSync(join(ledgerDir,'native-status.json'),JSON.stringify({version:VERSION,pid:process.pid,updatedAt:new Date().toISOString(),state,message,connections:connections.size},null,2));}catch{}
  }
  async function attach(target) {
    const {origin,protocol}=new URL(target.url);
    const client=await connectCdp(target.webSocketDebuggerUrl);
    let entry, nonce, bindingAttempted=false, evaluationAttempted=false;
    try {
      // Newer Antigravity builds serve the shell over loopback HTTP. Wait for
      // the desktop toolbar before sending any account data to an HTTP page.
      if(protocol==='http:' && !await client.evaluate(`Boolean(
        location.origin===${JSON.stringify(origin)} && window.electronNative &&
        document.querySelector('[data-testid="titlebar-more-actions"],[data-testid="toggle-aux-sidebar"],[data-testid="agy-titlebar-quick-trigger"]')
      )`))throw new Error('Waiting for Antigravity toolbar');
      nonce=randomBytes(24).toString('hex');
      const contexts=new Set();
      const template=readFileSync(join(root,'src','native-ui.mjs'),'utf8');
      const html=readFileSync(join(root,'dist','app.html'),'utf8');
      const revision=createHash('sha256').update(template).update(html).digest('hex').slice(0,16);
      let initialReport=null;
      try{
        initialReport=buildQuotaReport({ledgerDir});
        resetMonitor?.addToReport(initialReport);
      }catch{}
      const source=template.replace('__QUOTA_SPLIT_CONFIG__',()=>JSON.stringify({version:VERSION,revision,origin,nonce,html,initialReport,logo:readFileSync(join(root,'assets','logo-toolbar.svg'),'utf8')}));
      entry={client,source,origin,stamp:sourceStamp(),scriptId:null};
      client.onEvent(event=>{
        if(event.method==='Runtime.executionContextCreated') {
          const ctx=event.params.context;
          if(ctx.auxData?.isDefault && ctx.origin===origin)contexts.add(ctx.id);
        }
        if(event.method==='Runtime.executionContextDestroyed')contexts.delete(event.params.executionContextId);
        if(event.method==='Runtime.executionContextsCleared')contexts.clear();
        if(event.method!=='Runtime.bindingCalled' || event.params.name!=='__quotaSplitRequest' || !contexts.has(event.params.executionContextId))return;
        const {payload,executionContextId}=event.params;
        if(typeof payload!=='string' || payload.length>8192)return;
        let request;try{request=JSON.parse(payload);}catch{return;}
        if(request.nonce!==nonce || typeof request.id!=='string' || request.id.length>100)return;
        const replyToFrame = () => {
          let reply;
          try {
            const result=nativeTool(request.method,request.args,ledgerDir,resetMonitor);
            if(request.method!=='confirm_weekly_activation')resetMonitor?.addToReport(result.structuredContent);
            reply={id:request.id,result};
          } catch(error) {reply={id:request.id,error:error.message};}
          void client.evaluate(`window.__quotaSplitNative?.reply(${JSON.stringify(reply)})`,executionContextId).catch(()=>{});
        };
        if(resetMonitor && request.method==='refresh_quota_snapshot' && request.args?.refreshReset===true) {
          void resetMonitor.refresh().then(replyToFrame);
        } else replyToFrame();
      });
      await client.send('Runtime.enable');await client.send('Page.enable');
      bindingAttempted=true;
      await client.send('Runtime.addBinding',{name:'__quotaSplitRequest'});
      entry.scriptId=(await client.send('Page.addScriptToEvaluateOnNewDocument',{source})).identifier;
      evaluationAttempted=true;
      await client.evaluate(source);return entry;
    } catch(error){
      // Roll back each installed resource independently, including partial evaluation.
      try {
        if(entry?.scriptId)await client.send('Page.removeScriptToEvaluateOnNewDocument',{identifier:entry.scriptId}).catch(()=>{});
        if(evaluationAttempted)await client.evaluate(`if(window.__quotaSplitNative?.nonce===${JSON.stringify(nonce)})window.__quotaSplitNative.dispose()`).catch(()=>{});
        if(bindingAttempted)await client.send('Runtime.removeBinding',{name:'__quotaSplitRequest'}).catch(()=>{});
      } finally {client.close();}
      throw error;
    }
  }
  function poll() {
    if(inFlight || stopping || !releaseMutex)return inFlight || Promise.resolve();
    inFlight=runPoll().finally(()=>{inFlight=null;});
    return inFlight;
  }
  async function runPoll() {
    const errors=[];
    try {
      const targets=await discoverTargets();const ids=new Set(targets.map(t=>t.id));
      if(stopping)return;
      for(const [id,entry] of connections)if(!ids.has(id)||!entry.client.connected){entry.client.close();connections.delete(id);}
      for(const target of targets){
        if(stopping)break;
        try {
          const previous=connections.get(target.id);
          const originChanged=previous && previous.origin!==new URL(target.url).origin;
          if(previous && (originChanged || previous.stamp!==sourceStamp())) {
            if(!originChanged && await previous.client.evaluate('window.__quotaSplitNative?.editing===true'))continue;
            if(previous.scriptId)await previous.client.send('Page.removeScriptToEvaluateOnNewDocument',{identifier:previous.scriptId});
            previous.client.close();connections.delete(target.id);
          }
          if(!connections.has(target.id))connections.set(target.id,await attach(target));
          else {
            const entry=connections.get(target.id);
            const mounted=await entry.client.evaluate(`Boolean(window.__quotaSplitNative?.version===${JSON.stringify(VERSION)})`);
            if(!mounted)await entry.client.evaluate(entry.source);
          }
        } catch(error) {
          // A failed preflight must not force a reconnect over an active edit form.
          const entry=connections.get(target.id);
          if(entry && !entry.client.connected){entry.client.close();connections.delete(target.id);}
          errors.push(`${target.id}: ${error.message}`);
        }
      }
      const notice=resetMonitor?.peekNotice();
      if(notice && connections.size) {
        const entries=[...connections.values()];
        const command=`window.__quotaSplitNative?.notifyReset(${JSON.stringify(notice)})===true`;
        // Prefer the focused window and leave notifications queued while minimized.
        for(const entry of entries) {
          const shown=await entry.client.evaluate(`document.hasFocus() && (${command})`).catch(()=>false);
          if(shown){resetMonitor.consumeNotice(notice);break;}
        }
      }
    } catch(error) {errors.push(error.message);}
    if(connections.size){everConnected=true;lastSeen=Date.now();}
    status(connections.size?'connected':'waiting',errors.join('; '));
    if(temporary && everConnected && Date.now()-lastSeen>60000)setImmediate(()=>void stop().finally(()=>process.exit(0)));
  }
  function acquire() {
    if(stopping || releaseMutex || acquiring)return;
    acquiring=acquireNativeMutex(ledgerDir).then(release=>{
      lastMutexError='';
      if(stopping)return release?.();
      releaseMutex=release;
      if(releaseMutex)void poll();
    }).catch(error=>{
      if(lastMutexError!==error.message)console.error('[quota native]',error.message);
      lastMutexError=error.message;
    }).finally(()=>{acquiring=null;});
  }
  const timer=setInterval(()=>{if(releaseMutex)void poll();else acquire();},4000);
  if(!temporary)timer.unref();
  acquire();
  function stop() {
    return stopping ??= shutdown();
  }
  async function shutdown() {
    clearInterval(timer);
    await acquiring;
    if(!releaseMutex)return;
    try {
      await inFlight;
      await Promise.allSettled([...connections.values()].map(async entry=>{
        try {if(entry.scriptId)await entry.client.send('Page.removeScriptToEvaluateOnNewDocument',{identifier:entry.scriptId});await entry.client.evaluate('window.__quotaSplitNative?.dispose()');await entry.client.send('Runtime.removeBinding',{name:'__quotaSplitRequest'});}finally{entry.client.close();}
      }));
    } finally {
      connections.clear();
      status('stopped');
      await releaseMutex();
      releaseMutex=null;
    }
  }
  return {stop,get connected(){return [...connections.values()].some(entry=>entry.client.connected);}};
}

if(process.argv[1] && fileURLToPath(import.meta.url)===process.argv[1]) {
  const integration=startNativeIntegration({temporary:true});
  for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>void integration.stop().finally(()=>process.exit(0)));
}
