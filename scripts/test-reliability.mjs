import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { syncLedger, buildQuotaReport, setAccountMeta } from '../src/engine.mjs';
import { withLedgerLock, writeJsonAtomic } from '../src/ledger-storage.mjs';
import { createArchiveGuard } from '../src/archive-guard.mjs';

const engineUrl = new URL('../src/engine.mjs', import.meta.url).href;
const storageUrl = new URL('../src/ledger-storage.mjs', import.meta.url).href;
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'quota-reliability-'));
  t.after(() => rmSync(root, { recursive:true, force:true }));
  const powertoolsDir = join(root,'samples'), ledgerDir = join(root,'ledger');
  mkdirSync(powertoolsDir); mkdirSync(ledgerDir);
  return { root, powertoolsDir, ledgerDir, now:Date.now() };
}
function sample(f, points, id='user@example.test::gemini-weekly') {
  writeFileSync(join(f.powertoolsDir,'quota-samples.json'), JSON.stringify([{id,resetTimeMs:f.now+86400000,lastAt:f.now,checkpoints:points.map((p,i)=>({atMs:f.now-600000+i*60000,observedRequests:0,observedTokens:0,observedCost:0,...p}))}]));
}
function cycle(f) { return buildQuotaReport(f).accounts[0].pools[0].weekly; }
function worker(code, args=[]) {
  const child=spawn(process.execPath,['--input-type=module','-e',code,...args],{windowsHide:true,stdio:['ignore','pipe','pipe','ipc']});
  let errors='';child.stderr.on('data',x=>errors+=x);
  child.done=new Promise((resolve,reject)=>{child.on('error',reject);child.on('exit',code=>code===0?resolve():reject(new Error(errors||`worker exit ${code}`)));});
  return child;
}

test('invalid ledger JSON/schema and unreadable path never overwrite original', t=>{
  const f=fixture(t), path=join(f.ledgerDir,'ledger.json');
  sample(f,[{fraction:.9}]);
  for(const original of ['{broken', 'null','[]','{"cycles":[]}', '{"cycles":{"x":{"points":null,"resetTimeMs":1}}}']) {
    writeFileSync(path,original);
    assert.throws(()=>syncLedger(f));
    assert.equal(readFileSync(path,'utf8'),original);
    assert.throws(()=>setAccountMeta({...f,email:'u@test',alias:'keep'}));
    assert.equal(readFileSync(path,'utf8'),original);
  }
  rmSync(path);mkdirSync(path);
  assert.throws(()=>syncLedger(f));
  assert.deepEqual(readdirSync(path),[]);
});

test('corrupt source JSON and wrong source schema preserve ledger; retry succeeds',t=>{
  const f=fixture(t);sample(f,[{fraction:.9}]);syncLedger(f);
  const path=join(f.ledgerDir,'ledger.json'), before=readFileSync(path,'utf8');
  for(const source of ['quota-samples.json','account-timeline.json']) {
    for(const invalid of ['{','{}']) {
      writeFileSync(join(f.powertoolsDir,source),invalid);
      assert.throws(()=>syncLedger(f));assert.equal(readFileSync(path,'utf8'),before);
    }
    writeFileSync(join(f.powertoolsDir,source),'[]');
  }
  sample(f,[{fraction:.8}]);assert.equal(cycle(f).remainingFraction,.8);
});

test('counter regression remains unknown, cannot trigger other surge or inferred other total',t=>{
  const f=fixture(t);sample(f,[{fraction:1,observedRequests:100,observedTokens:1000,observedCost:10},{fraction:.7,observedRequests:2,observedTokens:20,observedCost:1},{fraction:.68,observedRequests:3,observedTokens:30,observedCost:2}]);
  const c=cycle(f);assert.ok(Math.abs(c.unknownFraction-.3)<1e-10);assert.equal(c.otherFraction,0);assert.equal(c.hasSurgeAlert,false);assert.equal(c.estimatedOtherFraction,null);assert.equal(c.recentSegments[1].kind,'unknown');assert.ok(Math.abs(c.selfFraction-.02)<1e-10);
  assert.ok(Math.abs(c.selfFraction+c.otherFraction+c.unknownFraction+c.untrackedInitialFraction+c.remainingFraction-1)<1e-10);
});

test('token regression and zero requests with positive tokens are not idle usage',t=>{
  const f=fixture(t);
  for(const next of [{observedRequests:11,observedTokens:10},{observedRequests:10,observedTokens:120}]) {
    sample(f,[{fraction:1,observedRequests:10,observedTokens:100},{fraction:.8,...next}]);
    rmSync(join(f.ledgerDir,'ledger.json'),{force:true});
    const c=cycle(f);assert.equal(c.otherFraction,0);assert.ok(c.unknownFraction>.19);
  }
});

test('surge evaluated after bounce correction; real surge still reported',t=>{
  const f=fixture(t);sample(f,[{fraction:1},{fraction:.8},{fraction:.98}]);
  let c=cycle(f);assert.equal(c.hasSurgeAlert,false);assert.equal(c.recentSegments[0].surge,false);assert.ok(Math.abs(c.otherFraction-.02)<1e-10);
  rmSync(join(f.ledgerDir,'ledger.json'));sample(f,[{fraction:1},{fraction:.8}]);c=cycle(f);assert.equal(c.hasSurgeAlert,true);assert.equal(c.recentSegments[0].surge,true);
});

test('failed archive/report never acknowledges mtime; new mtime during operation is not lost',()=>{
  let mtime=1,fail=true,calls=0;
  const guard=createArchiveGuard(()=>mtime,()=>{calls++;if(fail)throw new Error('write failed');});
  assert.throws(()=>guard.check());fail=false;assert.equal(guard.check(),true);assert.equal(guard.check(),false);assert.equal(calls,2);
  mtime=2;assert.throws(()=>guard.run(()=>{throw new Error('report failed');}));assert.equal(guard.check(),true);
  guard.run(()=>{mtime=3;});assert.equal(guard.check(),true);
});

test('unchanged inputs skip the writer lock and timeline-only updates still archive', t => {
  const f = fixture(t);
  sample(f, [{ fraction: .9 }]);
  const first = syncLedger(f);
  const original = readFileSync(first.ledgerPath, 'utf8');
  withLedgerLock(first.ledgerPath, () => {
    const next = syncLedger({ ...f, now: f.now + 1000 });
    assert.equal(next.touchedCycles, 0);
    assert.equal(readFileSync(first.ledgerPath, 'utf8'), original);
  });
  writeFileSync(join(f.powertoolsDir, 'account-timeline.json'),
    JSON.stringify([{ email: 'active@example.test', sinceMs: f.now }]));
  const next = syncLedger(f);
  assert.equal(next.ledger.activeEmail, 'active@example.test');
  assert.deepEqual(next.ledger.cycles, first.ledger.cycles);
  assert.equal(Object.keys(syncLedger({ ...f, now: f.now + 40 * 86400000 }).ledger.cycles).length, 0);
});

test('concurrent metadata saves and sample archival preserve every writer',async t=>{
  const f=fixture(t);
  const children=Array.from({length:10},(_,i)=>worker(`
    import {setAccountMeta,syncLedger} from ${JSON.stringify(engineUrl)};
    import {mkdirSync,writeFileSync} from 'node:fs';import {join} from 'node:path';
    const [root,ledgerDir,index]=process.argv.slice(1);const powertoolsDir=join(root,'samples-'+index);mkdirSync(powertoolsDir);
    writeFileSync(join(powertoolsDir,'quota-samples.json'),JSON.stringify([{id:index+'@test::gemini-weekly',resetTimeMs:Date.now()+86400000,checkpoints:[{atMs:Date.now(),fraction:.9}]}]));
    process.send('ready');process.once('message',()=>{for(let j=0;j<6;j++){setAccountMeta({ledgerDir,email:index+'-'+j+'@test',alias:'saved'});syncLedger({ledgerDir,powertoolsDir});}process.disconnect();});
  `,[f.root,f.ledgerDir,String(i)]));
  await Promise.all(children.map(c=>once(c,'message')));children.forEach(c=>c.send('go'));
  const results=await Promise.allSettled(children.map(c=>c.done));
  for(const result of results)if(result.status==='rejected')throw result.reason;
  const ledger=JSON.parse(readFileSync(join(f.ledgerDir,'ledger.json')));
  assert.equal(Object.keys(ledger.accountMeta).length,60);assert.equal(Object.keys(ledger.cycles).length,10);
  assert.deepEqual(readdirSync(f.ledgerDir).sort(),['ledger.json','ledger.json.locks']);
  assert.deepEqual(readdirSync(join(f.ledgerDir,'ledger.json.locks')),[]);
});

test('live writer is never expired; abandoned writer can recover after termination',async t=>{
  const f=fixture(t),file=join(f.ledgerDir,'ledger.json');
  const c=worker(`import {withLedgerLock} from ${JSON.stringify(storageUrl)};withLedgerLock(process.argv[1],()=>{process.send('locked');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30000);});process.disconnect();`,[file]);
  c.done.catch(()=>{});await once(c,'message');
  assert.throws(()=>withLedgerLock(file,()=>assert.fail('live lock stolen'),100),/账本/);
  c.kill();await once(c,'exit');
  assert.equal(setAccountMeta({ledgerDir:f.ledgerDir,email:'recovered@test',alias:'ok'}).ok,true);
  // Interrupted ticket stays immutable; future writers ignore its dead owner.
  assert.equal(readdirSync(join(f.ledgerDir,'ledger.json.locks')).length,2);
});

test('failed atomic replacement cleans temporary file',t=>{
  const f=fixture(t),target=join(f.ledgerDir,'directory');mkdirSync(target);
  assert.throws(()=>writeJsonAtomic(target,{test:true}));assert.deepEqual(readdirSync(f.ledgerDir),['directory']);
});

test('MCP invalid save is an error, never success',async t=>{
  const f=fixture(t);
  const c=spawn(process.execPath,['src/server.mjs','--data-dir',f.ledgerDir],{env:{...process.env,HOME:f.root,USERPROFILE:f.root,QUOTA_SPLIT_NATIVE:'0',QUOTA_SPLIT_RESET_MONITOR:'0'},windowsHide:true,stdio:['pipe','pipe','pipe']});
  let output='';c.stdout.on('data',x=>output+=x);c.stderr.resume();
  c.stdin.end(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'set_account_meta',arguments:{email:'  '}}})+'\n');
  await once(c,'exit');const response=JSON.parse(output.trim());assert.equal(response.error.code,-32602);assert.equal(response.result,undefined);
});

test('critical sections never overlap under contention',async t=>{
  const f=fixture(t),file=join(f.ledgerDir,'ledger.json');
  const children=Array.from({length:8},()=>worker(`
    import {withLedgerLock} from ${JSON.stringify(storageUrl)};
    import {openSync,closeSync,unlinkSync,readFileSync,writeFileSync} from 'node:fs';
    const file=process.argv[1];process.send('ready');process.once('message',()=>{
      for(let i=0;i<12;i++)withLedgerLock(file,()=>{
        const guard=file+'.exclusive';const fd=openSync(guard,'wx');
        try{let n=0;try{n=Number(readFileSync(file,'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,2);writeFileSync(file,String(n+1));
        }finally{closeSync(fd);unlinkSync(guard);}
      });process.disconnect();
    });
  `,[file]));
  await Promise.all(children.map(c=>once(c,'message')));children.forEach(c=>c.send('go'));
  const results=await Promise.allSettled(children.map(c=>c.done));for(const result of results)if(result.status==='rejected')throw result.reason;
  assert.equal(readFileSync(file,'utf8'),'96');
});
