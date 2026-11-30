// Deploy the one built UI to already-cached MCP panels without restarting Antigravity.
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectCdp } from '../src/native-cdp.mjs';

const root=join(dirname(fileURLToPath(import.meta.url)),'..');
const html=readFileSync(join(root,'dist','app.html'),'utf8');
const revision=html.match(/name="quota-panel-revision" content="([^"]+)"/)?.[1];
if(!revision)throw new Error('Build the shared panel first');
const port=Number(readFileSync(join(process.env.APPDATA,'Antigravity','DevToolsActivePort'),'utf8').split(/\r?\n/)[0]);
if(!Number.isInteger(port)||port<1||port>65535)throw new Error('Invalid local debug port');
const targets=await(await fetch(`http://127.0.0.1:${port}/json/list`,{signal:AbortSignal.timeout(3000)})).json();
let updated=0;
for(const target of targets.filter(t=>t.type==='iframe')) {
  const client=await connectCdp(target.webSocketDebuggerUrl);
  try {
    const state=await client.evaluate(`(()=>{
      if(location.protocol!=='blob:' || document.title!=='拼车额度' || window.__QUOTA_SPLIT_NATIVE__ || !document.querySelector('#refreshBtn') || ![...document.scripts].some(s=>s.textContent.includes('agy-quota-split')))return null;
      return {revision:document.querySelector('meta[name="quota-panel-revision"]')?.content,editing:!!document.querySelector('#metaForm')};
    })()`);
    if(!state || state.revision===revision)continue;
    if(state.editing)throw new Error('A quota panel has an open metadata form; finish or cancel editing before syncing.');
    await client.evaluate(`(()=>{const url=URL.createObjectURL(new Blob([${JSON.stringify(html)}],{type:'text/html'}));setTimeout(()=>location.replace(url),0);return true;})()`);
    let ready=false;
    for(let attempt=0;attempt<50;attempt++) {
      await new Promise(resolve=>setTimeout(resolve,100));
      try {
        ready=await client.evaluate(`document.querySelector('meta[name="quota-panel-revision"]')?.content===${JSON.stringify(revision)} && !!document.querySelector('#refreshBtn') && !document.querySelector('#refreshBtn').disabled && (!!document.querySelector('.pool-tab') || document.querySelector('.card.muted')?.textContent.includes('暂未找到')) && !document.querySelector('.err-banner')`);
        if(ready)break;
      }catch(error){if(!/context|navigat/i.test(error.message))throw error;}
    }
    if(!ready)throw new Error('Updated MCP panel did not become ready; check its visible error.');
    updated++;
  }finally{client.close();}
}
console.log(`Shared UI ${revision}: updated ${updated} cached MCP panel(s). Native overlay reloads this build on its next 4-second check.`);
