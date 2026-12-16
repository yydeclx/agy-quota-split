import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createInterface } from 'node:readline';
import { createServer } from 'node:http';
import { connectCdp } from '../src/native-cdp.mjs';
import { checkMac, installMac } from './install-macos.mjs';
import { copyDistribution, name } from './distribution.mjs';

const source = resolve(process.env.QUOTA_SPLIT_MAC_BUNDLE || '.');
const version = JSON.parse(readFileSync(join(source, 'plugin.json'))).version;
const json = path => JSON.parse(readFileSync(path, 'utf8'));
function save(path, data) { writeFileSync(path, JSON.stringify(data)); }

function fixture(t) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'quota-macos-')));
  t.after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 3 }));
  const home = join(temp, '本机 User');
  const config = join(home, '.gemini', 'config');
  const plugins = join(config, 'plugins');
  const root = join(plugins, name);
  const settings = join(config, 'config.json');
  const data = join(home, '.gemini', 'antigravity', 'plugin_data');
  const samples = join(data, 'agy-powertools', 'quota-samples.json');
  const ledgerDir = join(data, name);
  const profile = join(home, 'Library', 'Application Support', 'Antigravity');
  for (const dir of [join(plugins, 'agy-powertools'), join(data, 'agy-powertools'), ledgerDir, join(profile, 'bin')])
    mkdirSync(dir, {recursive:true});
  save(join(plugins, 'agy-powertools/plugin.json'), { name:'agy-powertools' });
  const inspector = join(plugins,'agy-powertools/sidecars/inspector');
  mkdirSync(inspector,{recursive:true});
  save(join(inspector,'sidecar.json'),{command:'node',args:['main.mjs']});
  writeFileSync(join(inspector,'main.mjs'),'export {};\n');
  save(settings, { editor: { scale: 1.1 }, plugins: { 'agy-powertools': { enabled:true }, [name]: { enabled:false, custom:1 } } });
  const env = { ...process.env, HOME:home, USERPROFILE:home, PLUGIN_DATA:ledgerDir,
    QUOTA_SPLIT_RESET_MONITOR:'0', ANTIGRAVITY_USER_DATA_DIR:profile };
  for (const key of ['QUOTA_SPLIT_APP_HTML','QUOTA_SPLIT_NATIVE','QUOTA_SPLIT_NODE_BIN','ANTIGRAVITY_CDP_PORT_FILE','AGY_BROWSER_ACTIVE_PORT_FILE']) delete env[key];
  return { temp, home, config, plugins, root, settings, data, samples, ledgerDir, profile, env, source };
}

test('ARM64 distribution uses portable MCP arguments and ships only its runtime', t => {
  const f = fixture(t);
  const target = join(f.temp, 'bundle');
  copyDistribution(source, target, { macOS:true });
  assert.deepEqual(json(join(target, 'mcp_config.json')).mcpServers['quota-split'], {
    command: '/bin/sh', args: ['${PLUGIN_ROOT}/scripts/macos-node.sh','${PLUGIN_ROOT}/src/server.mjs','--data-dir','${PLUGIN_DATA}'],
  });
  for (const file of ['Install.command', 'Check.command', 'scripts/macos-node.sh']) {
    const content = readFileSync(join(target, file), 'utf8');
    assert.ok(content.startsWith('#!/bin/sh\n') && !content.includes('\r'));
  }
  for (const file of ['node_modules', 'ledger.json', '.git', 'accounts.json', '.env']) assert.ok(!existsSync(join(target, file)));
  assert.deepEqual(json(join(target, 'hooks.json')), {});
});

test('Mac upgrade preserves settings, backs up previous code and never replaces ledger or PowerTools', t => {
  const f = fixture(t);
  const ledger = join(f.ledgerDir, 'ledger.json');
  save(ledger,{ cycles:{}, accountMeta:{ 'local@example.invalid':{ alias:'测试' } } });
  const previousLedger = readFileSync(ledger);
  assert.equal(installMac(f).version, version);
  const config = json(f.settings);
  assert.deepEqual(config.editor, {scale:1.1});
  assert.deepEqual(config.plugins[name], { enabled:true, custom:1 });
  assert.deepEqual(config.plugins['agy-powertools'], {enabled:true});
  writeFileSync(join(f.root,'keep.txt'),'old');
  const { backup } = installMac(f);
  assert.equal(readFileSync(join(backup,'keep.txt'),'utf8'), 'old');
  assert.ok(!backup.startsWith(f.plugins));
  assert.deepEqual(readFileSync(ledger),previousLedger);
  assert.deepEqual(json(f.settings),config);
  assert.equal(checkMac(f.home).dependency,true);
  assert.equal(checkMac(f.home).archived,false);
  assert.equal(checkMac(f.home).running,false);
});

test('Mac installer refuses malformed settings, a foreign directory or a partial upgrade', t => {
  const f = fixture(t);
  const config = readFileSync(f.settings);
  for (const invalid of ['{oops','{"plugins":[]}', '{"plugins":{"agy-quota-split":false}}']) {
    writeFileSync(f.settings,invalid);
    assert.throws(()=>installMac(f), /config\.json/);
    assert.equal(readFileSync(f.settings,'utf8'),invalid);
    assert.ok(!existsSync(f.root));
  }
  writeFileSync(f.settings,config);
  mkdirSync(f.root);
  save(join(f.root,'plugin.json'),{name:'different'});
  assert.throws(()=>installMac(f),/同名/);
  save(join(f.root,'plugin.json'),{name,version:'1.0.0'});
  assert.throws(()=>installMac({...f,source:f.root}), /ENOENT/);
  assert.equal(json(join(f.root,'plugin.json')).version,'1.0.0');
  assert.deepEqual(readFileSync(f.settings),config);
});

test('A concurrent config edit rolls back the code swap and keeps the newer settings', t => {
  const f = fixture(t);
  installMac(f);
  writeFileSync(join(f.root,'original.txt'),'original');
  const config = json(f.settings);
  config.plugins[name].enabled = false;
  save(f.settings,config);
  const rename = fs.renameSync;
  const mock = t.mock.method(fs,'renameSync',(from,to)=>{
    rename(from,to);
    if (to.endsWith(name) && from.includes('-stage-')) save(f.settings,{ ...config, changedByHost:true });
  });
  syncBuiltinESMExports();
  try { assert.throws(()=>installMac(f), /配置已变更/); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(readFileSync(join(f.root,'original.txt'),'utf8'),'original');
  assert.deepEqual(json(f.settings),{ ...config, changedByHost:true });
});

for (const when of ['before claim','at publish']) test('Mac preserves other configuration writes ' + when, t => {
  const f = fixture(t);
  const edited = { changedByHost:when, plugins:{ 'agy-powertools':{enabled:false} } };
  const op = when === 'before claim' ? 'renameSync' : 'linkSync';
  const original = fs[op];
  const mock = t.mock.method(fs,op,(from,to)=>{
    if (from===f.settings || to===f.settings) save(f.settings,edited);
    original(from,to);
  });
  syncBuiltinESMExports();
  try { assert.throws(()=>installMac(f),/配置已变更/); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(json(f.settings),edited);
  assert.equal(existsSync(f.root),false);
});

test('First install with no config or PowerTools is visible as pending, without writing samples', t => {
  const f = fixture(t);
  rmSync(f.settings);
  rmSync(join(f.plugins,'agy-powertools'),{recursive:true});
  installMac(f);
  const check = checkMac(f.home);
  assert.equal(check.installed,true);
  assert.equal(check.dependency,false);
  assert.equal(check.lastSample,0);
  assert.ok(!existsSync(f.samples) && !existsSync(join(f.ledgerDir,'ledger.json')));
});

test('Mac enablement preserves exact large numbers, keeps a private original and refuses linked paths', async t => {
  const f = fixture(t);
  const original = '{"accountId":900719925474099312345,"threshold":1.2300000000000000123,"plugins":{}}';
  writeFileSync(f.settings,original);
  const result = installMac(f);
  assert.equal(readFileSync(join(result.backupDir,'config.json'),'utf8'),original);
  assert.match(readFileSync(f.settings,'utf8'), /900719925474099312345/);
  assert.match(readFileSync(f.settings,'utf8'), /1\.2300000000000000123/);
  const { symlinkSync, renameSync } = await import('node:fs');
  const outside = join(f.temp,'external');
  renameSync(f.plugins,outside);
  symlinkSync(outside,f.plugins,process.platform==='win32'?'junction':'dir');
  assert.throws(()=>installMac(f),/链接/);
  assert.ok(existsSync(join(outside,name,'plugin.json')));
});

test('Mac check rejects broken server arguments, missing runtime files and an incomplete provider', t => {
  const f = fixture(t);
  installMac(f);
  const mcp = join(f.root,'mcp_config.json');
  const config = json(mcp);
  save(mcp,{mcpServers:{'quota-split':{command:'/bin/sh',args:[]}}});
  assert.equal(checkMac(f.home).installed,false);
  save(mcp,config);
  assert.equal(checkMac(f.home).installed,true);
  rmSync(join(f.root,'src/native-host.mjs'));
  rmSync(join(f.plugins,'agy-powertools/sidecars/inspector/main.mjs'));
  assert.equal(checkMac(f.home).installed,false);
  assert.equal(checkMac(f.home).dependency,false);
});

function command(f, file) {
  const result = spawnSync(join(source, file), [], { env:f.env, cwd:f.temp, encoding:'utf8', timeout:15000 });
  assert.ifError(result.error);
  return result;
}

function start(f) {
  const mcp = json(join(f.root,'mcp_config.json')).mcpServers['quota-split'];
  const args = mcp.args.map(s => s.replace('${PLUGIN_ROOT}',f.root).replace('${PLUGIN_DATA}',f.ledgerDir));
  const native = process.platform === 'darwin';
  const child = spawn(native ? mcp.command : process.execPath, native ? args : args.slice(1), {
    env:{...f.env,...mcp.env},cwd:f.temp,windowsHide:true,stdio:['pipe','pipe','pipe'],
  });
  let errors = '';
  child.stderr.setEncoding('utf8').on('data',chunk=>errors+=chunk);
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  let id = 0;
  async function rpc(method, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc:'2.0', id:++id, method, params })+'\n');
    const {value,done} = await lines.next();
    assert.ok(!done, 'MCP closed unexpectedly. '+errors);
    const msg = JSON.parse(value);
    assert.equal(msg.id,id);
    assert.ok(!msg.error,JSON.stringify(msg.error));
    return msg.result;
  }
  async function stop() {
    if (child.exitCode !== null || child.signalCode) return;
    const closed = once(child,'close');
    child.stdin.end();
    const timer = setTimeout(()=>child.kill('SIGKILL'),5000);
    try { assert.equal((await closed)[0],0,errors); }
    finally { clearTimeout(timer); }
  }
  return {rpc,stop};
}

async function waitFor(check, message = 'MCP did not archive the latest committed PowerTools checkpoint', timeout = 13000) {
  const deadline = Date.now()+timeout;
  while (Date.now()<deadline) {
    if (await check()) return;
    await delay(150);
  }
  assert.fail(message);
}

test('Installed MCP boots without a shell profile, reads both windows, archives while closed, survives restart', {timeout:45000}, async t => {
  const f = fixture(t);
  const mac = process.platform === 'darwin';
  if (mac) {
    assert.equal(process.arch,'arm64');
    // Reproduce the wrapper and minimal PATH available to an app launched from Finder.
    const embedded = join(f.profile,'bin','agy-node');
    writeFileSync(embedded, '#!/bin/sh\nexport ELECTRON_RUN_AS_NODE=1\nexec "$TEST_AGY_EXECUTABLE" "$@"\n', {mode:0o755});
    f.env.TEST_AGY_EXECUTABLE = process.env.MAC_TEST_ELECTRON || process.execPath;
    f.env.PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
    delete f.env.ANTIGRAVITY_USER_DATA_DIR;
    const installed = command(f,'Install.command');
    assert.equal(installed.status,0,installed.stdout + installed.stderr);
    assert.match(installed.stdout,/arm64/);
    assert.equal(json(join(f.root,'mcp_config.json')).mcpServers['quota-split'].env.QUOTA_SPLIT_NODE_BIN,embedded);
    assert.equal(command(f,'Check.command').status,2);
  } else {
    installMac(f);
  }
  const now = Date.now();
  const sample = (window, fraction, hours) => ({
    id:'local@example.invalid::gemini-'+window, resetTimeMs:now+hours*3600000, lastAt:now-60000,
    checkpoints:[{atMs:now-60000, fraction, observedRequests:1, observedTokens:1400, observedCost:0.01}],
  });
  const points = [sample('weekly',.75,72),sample('5h',.6,3)];
  save(f.samples,points);
  let mcp = start(f);
  try {
    assert.equal((await mcp.rpc('initialize')).serverInfo.version,version);
    const panel = await mcp.rpc('resources/read',{uri:'ui://quota-split/panel.html'});
    assert.match(panel.contents[0].text,/quota-panel-revision/);
    const read = async () => (await mcp.rpc('tools/call',{name:'refresh_quota_snapshot',arguments:{}})).structuredContent.accounts[0].pools[0];
    const first = await read();
    assert.equal(first.weekly.remainingFraction,.75);
    assert.equal(first.fiveHour.remainingFraction,.6);
    await waitFor(()=>checkMac(f.home).running);
    assert.equal(checkMac(f.home).connected,false);
    points[0].checkpoints.push({atMs:now-5000, fraction:.72, observedRequests:2, observedTokens:1700, observedCost:0.02});
    points[0].checkpoints.push({...points[0].checkpoints.at(-1),atMs:now});
    save(f.samples,points);
    // No refresh or user invocation until the five-second background watcher commits.
    await waitFor(()=>checkMac(f.home).archived);
    assert.equal(checkMac(f.home).lastSample,now);
    assert.equal((await read()).weekly.remainingFraction,.72);
    await mcp.stop();
    assert.equal(checkMac(f.home).running,false);
    if (mac) {
      const upgraded = command(f,'Install.command');
      assert.equal(upgraded.status,0,upgraded.stdout + upgraded.stderr);
    } else installMac(f);
    mcp = start(f);
    assert.equal((await read()).weekly.remainingFraction,.72);
    const cycles = Object.values(json(join(f.ledgerDir,'ledger.json')).cycles);
    assert.equal(cycles.length,2);
    assert.equal(cycles.find(c=>c.window==='weekly').points.length,2);
  } finally { await mcp.stop(); }
});

// CI exercises the real CDP transport and sandboxed iframe in an isolated
// browser. The toolbar and local account are fixtures, never a signed-in client.
if (process.env.QUOTA_SPLIT_TEST_CHROME) test('Overlay opens on a loopback desktop fixture and a second MCP takes over', { timeout:65000 }, async t => {
  const f = fixture(t);
  const now = Date.now();
  save(f.samples,[{id:'quota-test@example.invalid::gemini-weekly', resetTimeMs:now+3600000, lastAt:now,
    checkpoints:[{atMs:now-1000, fraction:.75, observedRequests:1, observedTokens:4500, observedCost:.01}]}]);
  installMac(f);
  const server = createServer((req,res)=>{
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
    res.end('<!doctype html><body><script>window.electronNative={}</script><button data-testid="titlebar-more-actions">Menu</button></body>');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = spawn(process.env.QUOTA_SPLIT_TEST_CHROME, [
    '--headless=new','--no-first-run','--no-default-browser-check','--disable-background-networking',
    '--window-size=1450,920','--remote-debugging-port=0','--user-data-dir='+f.profile,origin,
  ], { stdio:'ignore',windowsHide:true });
  const portFile = join(f.profile,'DevToolsActivePort');
  let client, primary, standby;
  try {
    await once(browser,'spawn');
    await waitFor(()=>existsSync(portFile),'Chrome did not create its debug port file',20000);
    const port = Number(readFileSync(portFile,'utf8').split('\n')[0]);
    let page;
    await waitFor(async()=>{
      const targets = await (await fetch('http://127.0.0.1:'+port+'/json/list')).json();
      page = targets.find(x=>x.type==='page' && x.url===origin+'/');
      return page;
    },'Desktop fixture never opened');
    client = await connectCdp(page.webSocketDebuggerUrl);
    const trigger = 'document.querySelector("#quota-split-trigger")';
    primary = start(f);
    await primary.rpc('initialize');
    await waitFor(()=>checkMac(f.home).connected,'Native integration failed to attach');
    const ready = 'document.querySelector("#quota-split-dialog")?.dataset.ready==="true"';
    await waitFor(()=>client.evaluate(ready),'Panel did not render');
    await client.evaluate(trigger+'.click()');
    await waitFor(()=>client.evaluate('document.querySelector("#quota-split-dialog").dataset.phase==="open"'),'Dialog did not open');
    assert.equal(await client.evaluate('window.__quotaSplitNative.version'),version);
    const tree = await client.send('Accessibility.getFullAXTree');
    assert.ok(tree.nodes.some(n=>n.name?.value==='拼车额度'));
    // Sandboxed srcdoc frames may run in a separate renderer. Inspect actual
    // layout text, not the initial report serialized in the parent's HTML.
    const targets = await (await fetch('http://127.0.0.1:'+port+'/json/list')).json();
    const frame = targets.find(x=>x.type==='iframe' && x.url==='about:srcdoc');
    const renderer = frame ? await connectCdp(frame.webSocketDebuggerUrl) : client;
    try {
      const dom = await renderer.send('DOMSnapshot.captureSnapshot',{computedStyles:[]});
      const labels = dom.documents.flatMap(d=>d.layout.text.map(i=>dom.strings[i])).join(' ');
      assert.match(labels,/quota-test/, JSON.stringify(targets.map(x=>[x.type,x.url.slice(0,50)])));
      assert.match(labels,/75\.0%/);
    } finally { if (renderer !== client) renderer.close(); }
    if (process.platform === 'darwin') {
      const result = command(f,'Check.command');
      assert.equal(result.status,0,result.stdout + result.stderr);
      assert.ok(!result.stdout.includes('quota-test'));
    }
    const status = () => json(join(f.ledgerDir,'native-status.json'));
    const owner = status().pid;
    standby = start(f);
    await standby.rpc('initialize');
    assert.equal(status().pid,owner);
    await primary.stop();
    await waitFor(()=>checkMac(f.home).connected && status().pid!==owner,'Standby did not take over');
    await waitFor(()=>client.evaluate(ready),'Replacement panel did not render');
    assert.equal(await client.evaluate('document.querySelectorAll("#quota-split-trigger").length'),1);
  } finally {
    await Promise.allSettled([primary?.stop(),standby?.stop()]);
    if (client) {
      await client.send('Browser.close').catch(()=>{});
      client.close();
    }
    if (browser.pid && browser.exitCode===null && !browser.signalCode) {
      const timer = setTimeout(()=>browser.kill(),3000);
      await once(browser,'exit');
      clearTimeout(timer);
    }
    server.closeAllConnections();
    server.close();
  }
});
