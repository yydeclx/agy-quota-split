// Run with: node scripts/test-native-errors.mjs
// CDP and host tests use an isolated VM. Only the mutex tests use real child
// processes and private temporary directories. No user profile or desktop is used.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmdirSync, rmSync, statSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { test } from 'node:test';
import { acquireNativeMutex } from '../src/native-platform.mjs';

if (!vm.SourceTextModule) {
  const run = spawnSync(process.execPath, ['--experimental-vm-modules', fileURLToPath(import.meta.url)], {
    stdio: 'inherit', windowsHide: true,
  });
  if (run.error) throw run.error;
  process.exit(run.status ?? 1);
}

async function load(name, dependencies, globals = {}) {
  const url = new URL(`../src/${name}.mjs`, import.meta.url);
  const source = readFileSync(url, 'utf8');
  assert.ok(!source.includes('%TSD-Header'), 'Encrypted source must not be bypassed');
  const context = vm.createContext({ URL, console, ...globals });
  const module = new vm.SourceTextModule(source, {
    context, identifier: url.href, initializeImportMeta: meta => { meta.url = url.href; },
  });
  await module.link(specifier => {
    assert.ok(Object.hasOwn(dependencies, specifier), `Unmocked import: ${specifier}`);
    const values = dependencies[specifier];
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    }, { context });
  });
  await module.evaluate();
  return module.namespace;
}

const flush = async () => { for (let i = 0; i < 12; i++) await new Promise(setImmediate); };
const target = id => ({ id, url: 'https://localhost:1234/app', webSocketDebuggerUrl: `ws://localhost/${id}` });

async function discoveryFixture(platform = 'darwin', env = {}) {
  const windows = platform === 'win32';
  const state = { stats: [], regular: true, reads: [], requests: [], file: '55555\r\n/devtools/browser/test', targets: [], status: 200 };
  const api = await load('native-cdp', {
    'node:fs/promises': {
      async stat(file) {
        state.stats.push(file);
        if (state.statError) throw state.statError;
        return { isFile: () => state.regular };
      },
      async readFile(file) {
        state.reads.push(file);
        if (state.file instanceof Error) throw state.file;
        return state.file;
      },
    },
    'node:path': { join: (windows ? path.win32 : path.posix).join },
    'node:os': { homedir: () => windows ? 'C:\\Users\\test' : '/Users/test' },
  }, {
    process: { platform, env }, AbortSignal,
    fetch: async (url, options) => {
      state.requests.push(url);
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal instanceof AbortSignal);
      return { ok: state.status === 200, status: state.status, json: async () => state.targets };
    },
  });
  return { api, state };
}

test('macOS and Windows use the exact Antigravity profile or an explicit local override', async () => {
  for (const [platform, env, expected] of [
    ['darwin', { APPDATA: '/ignored' }, '/Users/test/Library/Application Support/Antigravity/DevToolsActivePort'],
    ['darwin', { ANTIGRAVITY_USER_DATA_DIR: '/Volumes/磁盘/Profile A' }, '/Volumes/磁盘/Profile A/DevToolsActivePort'],
    ['win32', {}, 'C:\\Users\\test\\AppData\\Roaming\\Antigravity\\DevToolsActivePort'],
    ['win32', { APPDATA: 'D:\\Roaming' }, 'D:\\Roaming\\Antigravity\\DevToolsActivePort'],
    ['win32', { APPDATA: 'D:\\Roaming', ANTIGRAVITY_USER_DATA_DIR: 'E:\\Custom' }, 'E:\\Custom\\DevToolsActivePort'],
  ]) {
    const { api, state } = await discoveryFixture(platform, env);
    await api.listDebugTargets();
    assert.deepEqual(state.reads, [expected]);
    assert.deepEqual(state.requests, ['http://127.0.0.1:55555/json/list']);
  }
});

for (const [platform, profile, primary, legacy] of [
  ['darwin', '/Users/test/profile', '/Users/test/自定义 CDP/Port', '/tmp/legacy.port'],
  ['win32', 'D:\\Profile', 'E:\\自定义 CDP\\Port', 'C:/Profiles/legacy.port'],
]) {
  test(platform + ' follows PowerTools port file precedence before the profile directory', async () => {
    const env = { ANTIGRAVITY_CDP_PORT_FILE: primary, AGY_BROWSER_ACTIVE_PORT_FILE: legacy, ANTIGRAVITY_USER_DATA_DIR: profile };
    const { api, state } = await discoveryFixture(platform, env);
    await api.listDebugTargets();
    env.ANTIGRAVITY_CDP_PORT_FILE = '';
    state.file = '43210\n/devtools/browser/legacy';
    await api.discoverTargets();
    delete env.AGY_BROWSER_ACTIVE_PORT_FILE;
    state.file = '12345';
    await api.listDebugTargets();
    const paths = platform === 'win32' ? path.win32 : path.posix;
    assert.deepEqual(state.stats, [primary, legacy]);
    assert.deepEqual(state.reads, [primary, legacy, paths.join(profile, 'DevToolsActivePort')]);
    assert.deepEqual(state.requests, [55555, 43210, 12345].map(port => 'http://127.0.0.1:' + port + '/json/list'));
  });

  test(platform + ' rejects unsafe explicit files without probing any path or port', async () => {
    const env = { ANTIGRAVITY_USER_DATA_DIR: profile };
    const { api, state } = await discoveryFixture(platform, env);
    const invalid = ['../port', 'https://example.org/port', 'file:///tmp/port', '//server/share/port',
      '\\\\server\\share\\port', '\\\\?\\UNC\\server\\port', '\\\\.\\pipe\\test',
      primary + '\0bad', primary + '\n', profile + '/', profile + '/..'];
    if (platform === 'win32') invalid.push('C:port', '\\port', 'C:\\port:stream', 'C:\\bad*name');
    for (const file of invalid) {
      env.ANTIGRAVITY_CDP_PORT_FILE = file;
      env.AGY_BROWSER_ACTIVE_PORT_FILE = legacy;
      await assert.rejects(api.listDebugTargets(), /Invalid local Antigravity CDP port file/);
      delete env.ANTIGRAVITY_CDP_PORT_FILE;
      env.AGY_BROWSER_ACTIVE_PORT_FILE = file;
      await assert.rejects(api.discoverTargets(), /Invalid local Antigravity CDP port file/);
    }
    assert.deepEqual([state.stats, state.reads, state.requests], [[], [], []]);
  });

  test(platform + ' missing, special or malformed port files never fall back to another profile', async () => {
    const env = { ANTIGRAVITY_CDP_PORT_FILE: primary, AGY_BROWSER_ACTIVE_PORT_FILE: legacy, ANTIGRAVITY_USER_DATA_DIR: profile };
    const { api, state } = await discoveryFixture(platform, env);
    state.statError = new Error('missing explicit port file');
    await assert.rejects(api.discoverTargets(), /missing explicit port file/);
    state.statError = null;
    state.regular = false;
    await assert.rejects(api.listDebugTargets(), /Invalid local Antigravity CDP port file/);
    state.regular = true;
    state.file = 'http://example.org:9222';
    await assert.rejects(api.listDebugTargets(), /Invalid local debug port/);
    assert.deepEqual(state.stats, [primary, primary, primary]);
    assert.deepEqual(state.reads, [primary]);
    assert.deepEqual(state.requests, []);
  });
}

test('relative, network and device profiles never reach the filesystem or network', async () => {
  for (const platform of ['darwin', 'win32']) {
    for (const dir of ['../test', 'file:///tmp/profile', 'https://example.org', '//server/share', '\\\\server\\share', '\\\\.\\pipe\\test']) {
      const { api, state } = await discoveryFixture(platform, { ANTIGRAVITY_USER_DATA_DIR: dir });
      await assert.rejects(api.listDebugTargets(), /local Antigravity user data directory/);
      assert.deepEqual([state.reads, state.requests], [[], []]);
    }
  }
});

test('missing or malformed port never triggers a scan and recovery rereads the same file', async () => {
  const { api, state } = await discoveryFixture('darwin', { ANTIGRAVITY_USER_DATA_DIR: '/local/profile' });
  state.file = new Error('missing file');
  await assert.rejects(api.discoverTargets(), /missing file/);
  for (const invalid of ['', '\n54321', '0', '-1', '65536', '1.2', '3e3', '0xff', 'localhost:9222']) {
    state.file = invalid;
    await assert.rejects(api.listDebugTargets(), /Invalid local debug port/);
  }
  assert.equal(state.requests.length, 0);
  state.file = '65535\n/devtools/browser/fake';
  await api.discoverTargets();
  state.file = '1';
  await api.listDebugTargets();
  assert.deepEqual(state.requests, ['http://127.0.0.1:65535/json/list', 'http://127.0.0.1:1/json/list']);
  assert.ok(state.reads.every(file => file === '/local/profile/DevToolsActivePort'));
});

test('CDP rejects redirects and unexpected list responses', async () => {
  const { api, state } = await discoveryFixture();
  state.status = 302;
  await assert.rejects(api.listDebugTargets(), /Debug discovery: 302/);
  state.status = 200;
  state.targets = { bad: true };
  await assert.rejects(api.discoverTargets(), /Invalid local debug target list/);
  assert.equal(state.requests.length, 2);
});

test('listDebugTargets preserves raw iframes, discoverTargets requires a loopback page and socket', async () => {
  const { api, state } = await discoveryFixture();
  const pages = ['http://127.0.0.1:63413/c/test', 'https://localhost:1234/app', 'http://[::1]:1234/',
    'https://example.org/', 'http://127.0.0.1.example.org/', 'http://example.org@localhost/',
    'file://localhost/path', 'data:text/html,test', 'bad'].map((url, i) => ({ ...target(String(i)), type: 'page', url }));
  pages.push({ ...pages[0], type: 'iframe', url: 'blob:https://localhost:1234/fixture' },
    { ...pages[0], webSocketDebuggerUrl: 'ws://example.org/page' },
    { ...pages[0], webSocketDebuggerUrl: 'ws://user@localhost/page' },
    { ...pages[0], webSocketDebuggerUrl: 'http://localhost/page' }, null);
  state.targets = pages;
  assert.equal(await api.listDebugTargets(), pages);
  assert.deepEqual(await api.discoverTargets(), pages.slice(0, 3));
});

// Exercise the actual non-Windows lock on every OS and the real named pipe on Windows.
for (const platform of process.platform === 'win32' ? ['darwin', 'win32'] : ['darwin']) {
  test(platform + ' mutex elects a single owner and survives abrupt termination and clean handoff', async t => {
    const ledger = mkdtempSync(path.join(tmpdir(), 'agy-native-' + '长目录'.repeat(12) + '-'));
    const lockFile = path.join(ledger, '.native-overlay.lock');
    const children = [];
    t.after(async () => {
      await Promise.all(children.map(async child => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
      }));
      rmSync(lockFile, { force: true });
      rmdirSync(ledger);
    });
    assert.ok(Buffer.byteLength(ledger) > 103);
    const moduleUrl = new URL('../src/native-platform.mjs', import.meta.url);
    const code = `
      import { acquireNativeMutex } from ${JSON.stringify(moduleUrl.href)};
      let release;
      process.on('message', async command => {
        if (command === 'release') {
          await release();
          release = null;
        } else {
          release = await acquireNativeMutex(process.argv[1], process.argv[2]);
        }
        process.send(Boolean(release));
      });
      process.send('ready');
    `;
    const reply = async child => (await once(child, 'message', { signal: AbortSignal.timeout(8000) }))[0];
    const ready = Array.from({ length: 4 }, () => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', code, ledger, platform], {
        windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      children.push(child);
      return reply(child);
    });
    await Promise.all(ready);
    async function elect() {
      const claims = children.map(reply);
      for (const child of children) child.send('claim');
      const winners = (await Promise.all(claims)).flatMap((owned, i) => owned ? [children[i]] : []);
      assert.equal(winners.length, 1);
      return winners[0];
    }
    const owner = await elect();
    const stamp = platform === 'darwin' && statSync(lockFile, { bigint: true }).mtimeNs;
    for (let i = 0; i < 3; i++) assert.equal(await acquireNativeMutex(ledger, platform), null);
    const exited = once(owner, 'exit');
    owner.kill('SIGKILL');
    await exited;
    children.splice(children.indexOf(owner), 1);
    const next = await elect();
    const released = reply(next);
    next.send('release');
    assert.equal(await released, false);
    const release = await acquireNativeMutex(ledger, platform);
    assert.equal(typeof release, 'function');
    try {
      assert.equal(await acquireNativeMutex(platform === 'win32' ? ledger.toUpperCase() : ledger, platform), null);
    } finally { await release(); }
    if (platform === 'darwin') {
      assert.deepEqual(readdirSync(ledger), ['.native-overlay.lock']);
      assert.equal(statSync(lockFile).size, 0);
      assert.equal(statSync(lockFile, { bigint: true }).mtimeNs, stamp);
    } else assert.deepEqual(readdirSync(ledger), []);
  });
}

async function hostFixture(t, options = {}) {
  const state = {
    targets: [target('a')], clients: [], statuses: [], intervals: new Set(), stamp: 1,
    metaResult: { ok: true }, reportCalls: 0, metaCalls: 0, acquisitions: 0, releases: 0, discoveries: 0, ...options,
  };
  const ledgerDir = path.resolve('virtual-native-errors-ledger');
  const api = await load('native-host', {
    'node:fs': {
      readFileSync(file) {
        const name = path.basename(file);
        if (state.readFailure === name) throw new Error(`read failed: ${name}`);
        if (name === 'plugin.json') return JSON.stringify({ version: '1.5.0' });
        if (name === 'native-ui.mjs') return 'globalThis.__fixtureConfig = __QUOTA_SPLIT_CONFIG__';
        if (name === 'app.html') return '<html>fixture</html>';
        if (name === 'logo-toolbar.svg') return '<svg/>';
        assert.fail(`Unexpected read: ${file}`);
      },
      statSync() { if (state.statFailure) throw new Error('stat failed'); return { mtimeMs: state.stamp }; },
      mkdirSync(dir) { assert.equal(dir, ledgerDir); },
      writeFileSync(file, value) {
        assert.equal(file, path.join(ledgerDir, 'native-status.json'));
        state.statuses.push(JSON.parse(value));
      },
    },
    './native-platform.mjs': { async acquireNativeMutex(dir) {
      assert.equal(dir, ledgerDir);
      state.acquisitions++;
      if (state.acquireGate) await state.acquireGate;
      if (state.busy) return null;
      return () => {
        state.releases++;
        state.releasedWithClients = state.clients.some(client => client.connected);
      };
    } },
    'node:crypto': { createHash, randomBytes },
    'node:path': { dirname: path.dirname, join: path.join },
    'node:url': { fileURLToPath },
    './engine.mjs': {
      defaultLedgerDataDir: () => ledgerDir,
      setAccountMeta(args) {
        assert.equal(args.ledgerDir, ledgerDir);
        state.metaCalls++;
        if (state.metaFailure) throw new Error(state.metaFailure);
        return state.metaResult;
      },
      buildQuotaReport({ ledgerDir: actual }) {
        assert.equal(actual, ledgerDir);
        state.reportCalls++;
        if (state.reportFailure) throw new Error('report failed');
        return { fixture: true };
      },
    },
    './native-cdp.mjs': {
      async discoverTargets() {
        state.discoveries++;
        if (state.discoveryFailure) throw new Error('discovery failed');
        return state.targets;
      },
      async connectCdp(url) {
        const id = url.split('/').at(-1);
        if (state.connectFailure === id) throw new Error(`connect failed: ${id}`);
        const client = {
          id, connected: true, closes: 0, calls: [], editing: false, mounted: true,
          onEvent(fn) { if (state.listenerFailure) throw new Error('listener failed'); client.emit = fn; },
          close() { client.connected = false; client.closes++; },
          async send(method, params) {
            client.calls.push({ method, params });
            if (state.sendFailure === method || client.sendFailure === method ||
                (state.cleanupFailure && method.startsWith('Page.remove')) ||
                (state.cleanupFailure && method === 'Runtime.removeBinding')) throw new Error(`send failed: ${method}`);
            if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: `script-${id}` };
            return {};
          },
          async evaluate(expression, contextId) {
            client.calls.push({ expression, contextId });
            if (expression.includes('window.electronNative')) {
              return vm.runInNewContext(expression, {
                location: { origin: state.pageOrigin }, window: { electronNative: state.desktop },
                document: { querySelector: selector => state.toolbar && selector.includes('titlebar-more-actions') },
              });
            }
            if (expression.startsWith('globalThis.__fixtureConfig')) {
              client.config = JSON.parse(expression.split(' = ')[1]);
              if (state.evaluateGate) await state.evaluateGate;
              if (state.evaluateFailure || state.evaluateFailureTarget === id) throw new Error('evaluate failed');
              return;
            }
            if (expression.includes('dispose()') && state.cleanupFailure) throw new Error('dispose failed');
            if (expression.includes('editing===')) {
              if (client.editFailure) throw new Error('editing probe failed');
              return client.editing;
            }
            if (expression.startsWith('Boolean(')) {
              if (client.mountFailure) throw new Error('mount probe failed');
              return client.mounted;
            }
          },
        };
        state.clients.push(client);
        return client;
      },
    },
  }, {
    process: { argv: [], pid: 123, exit: () => assert.fail('Unexpected process exit') },
    setInterval(fn) { state.intervals.add(fn); return { fn, unref() {} }; },
    clearInterval(timer) { state.intervals.delete(timer.fn); }, setImmediate,
  });
  const integration = api.startNativeIntegration({ ledgerDir });
  t.after(async () => {
    await integration.stop();
    assert.equal(state.intervals.size, 0);
    assert.ok(!state.releasedWithClients, 'Ownership must outlive all CDP clients');
    assert.ok(state.clients.every(client => !client.connected), 'Every acquired client must be closed');
  });
  await flush();
  return {
    state, api, integration, ledgerDir,
    async tick() { for (const callback of state.intervals) callback(); await flush(); },
    get status() { return state.statuses.at(-1); },
  };
}

test('a waiting host retries without polling CDP or overwriting the owner status', async t => {
  const f = await hostFixture(t, { busy: true });
  await f.tick();
  assert.equal(f.state.acquisitions, 2);
  assert.equal(f.state.discoveries, 0);
  assert.equal(f.state.statuses.length, 0);
  assert.equal(f.integration.connected, false);
  f.state.busy = false;
  await f.tick();
  assert.equal(f.integration.connected, true);
  await f.tick();
  assert.equal(f.state.acquisitions, 3);
  assert.equal(f.state.statuses.length, 1);
  await f.integration.stop();
  assert.equal(f.state.releases, 1);
});

test('a late acquisition releases once without attaching or publishing after stop', async t => {
  let finish;
  const acquireGate = new Promise(resolve => { finish = resolve; });
  const f = await hostFixture(t, { acquireGate });
  await f.tick();
  const stopped = f.integration.stop();
  assert.equal(f.integration.stop(), stopped);
  finish();
  await stopped;
  assert.equal(f.state.acquisitions, 1);
  assert.equal(f.state.releases, 1);
  assert.equal(f.state.discoveries, 0);
  assert.equal(f.state.statuses.length, 0);
});

test('HTTP startup waits for the desktop toolbar and reattaches after a local port change', async t => {
  const page = { ...target('a'), url: 'http://127.0.0.1:1234/c/test' };
  const f = await hostFixture(t, { targets: [page], pageOrigin: 'http://127.0.0.1:1234', toolbar: true });
  assert.equal(f.status.connections, 0);
  f.state.desktop = {};
  f.state.toolbar = false;
  await f.tick();
  f.state.toolbar = true;
  f.state.pageOrigin = 'http://127.0.0.1:5678';
  await f.tick();
  assert.equal(f.integration.connected, false);
  assert.equal(f.state.reportCalls, 0);
  assert.ok(f.state.clients.every(c => c.closes === 1 && !c.calls.some(call => call.method)));
  f.state.pageOrigin = new URL(page.url).origin;
  await f.tick();
  assert.equal(f.status.connections, 1);
  const previous = f.state.clients.at(-1);
  assert.equal(previous.config.origin, f.state.pageOrigin);
  page.url = f.state.pageOrigin = 'http://127.0.0.1:5678';
  await f.tick();
  assert.equal(previous.closes, 1);
  assert.equal(f.state.clients.at(-1).config.origin, f.state.pageOrigin);
  assert.equal(f.status.connections, 1);
});

for (const file of ['native-ui.mjs', 'app.html', 'logo-toolbar.svg']) {
  test(`attach closes socket when reading ${file} fails`, async t => {
    const f = await hostFixture(t, { readFailure: file });
    assert.equal(f.state.clients[0].closes, 1);
    assert.equal(f.status.connections, 0);
    assert.match(f.status.message, /read failed/);
  });
}

for (const option of ['statFailure', 'listenerFailure']) {
  test(`attach closes socket on ${option}`, async t => {
    const f = await hostFixture(t, { [option]: true });
    assert.equal(f.state.clients[0].closes, 1);
    assert.equal(f.status.connections, 0);
  });
}

for (const method of ['Runtime.enable', 'Page.enable', 'Runtime.addBinding', 'Page.addScriptToEvaluateOnNewDocument']) {
  test(`attach cleans failed ${method}`, async t => {
    const f = await hostFixture(t, { sendFailure: method });
    const client = f.state.clients[0];
    assert.equal(client.closes, 1);
    assert.equal(f.status.connections, 0);
    if (['Runtime.addBinding', 'Page.addScriptToEvaluateOnNewDocument'].includes(method)) {
      assert.ok(client.calls.some(call => call.method === 'Runtime.removeBinding'));
    }
  });
}

for (const cleanupFailure of [false, true]) {
  test(`partial evaluation rolls back script, owned UI and binding; cleanupFailure=${cleanupFailure}`, async t => {
    const f = await hostFixture(t, { evaluateFailure: true, cleanupFailure });
    const client = f.state.clients[0];
    assert.equal(client.closes, 1);
    assert.match(f.status.message, /evaluate failed/);
    assert.ok(client.calls.some(call => call.method === 'Page.removeScriptToEvaluateOnNewDocument'));
    assert.ok(client.calls.some(call => call.expression?.includes(`nonce===${JSON.stringify(client.config.nonce)}`)));
    assert.ok(client.calls.some(call => call.method === 'Runtime.removeBinding'));
  });
}

test('a failed target neither disconnects an existing target nor skips later targets; next poll retries', async t => {
  const f = await hostFixture(t);
  const first = f.state.clients[0];
  f.state.targets = [target('a'), target('bad'), target('later')];
  f.state.connectFailure = 'bad';
  await f.tick();
  assert.equal(first.closes, 0);
  assert.equal(f.status.connections, 2);
  assert.match(f.status.message, /bad: connect failed/);
  f.state.connectFailure = null;
  await f.tick();
  assert.equal(f.status.connections, 3);
  assert.equal(f.status.message, '');
  assert.equal(f.state.clients.filter(client => client.id === 'a').length, 1);
});

test('a partially installed target is rolled back while earlier and later targets stay connected', async t => {
  const f = await hostFixture(t, {
    targets: [target('a'), target('bad'), target('later')], evaluateFailureTarget: 'bad',
  });
  assert.equal(f.status.connections, 2);
  assert.match(f.status.message, /bad: evaluate failed/);
  assert.deepEqual(f.state.clients.map(client => client.closes), [0, 1, 0]);
  f.state.evaluateFailureTarget = null;
  await f.tick();
  assert.equal(f.status.connections, 3);
  assert.equal(f.status.message, '');
  assert.equal(f.state.clients.filter(client => client.id === 'a').length, 1);
  assert.equal(f.state.clients.filter(client => client.id === 'later').length, 1);
});

test('discovery failure retains connected targets, then successful discovery prunes missing targets', async t => {
  const f = await hostFixture(t, { targets: [target('a'), target('b')] });
  f.state.discoveryFailure = true;
  await f.tick();
  assert.equal(f.status.state, 'connected');
  assert.match(f.status.message, /discovery failed/);
  assert.ok(f.state.clients.every(client => client.closes === 0));
  f.state.discoveryFailure = false;
  f.state.targets = [target('b')];
  await f.tick();
  assert.equal(f.state.clients[0].closes, 1);
  assert.equal(f.state.clients[1].closes, 0);
  assert.equal(f.status.connections, 1);
});

test('editing defers hot reload per target and reload resumes after editing ends', async t => {
  const f = await hostFixture(t, { targets: [target('a'), target('b')] });
  const [a, b] = f.state.clients;
  a.editing = true;
  f.state.stamp++;
  await f.tick();
  assert.equal(a.closes, 0);
  assert.ok(!a.calls.some(call => call.method === 'Page.removeScriptToEvaluateOnNewDocument'));
  assert.equal(b.closes, 1);
  a.editing = false;
  await f.tick();
  assert.equal(a.closes, 1);
  assert.equal(f.state.clients.filter(client => client.id === 'a').length, 2);
});

for (const failure of ['stat', 'editing', 'remove-script', 'mount']) {
  test(`${failure} failure retains the previous connection and recovers without disturbing peers`, async t => {
    const f = await hostFixture(t, { targets: [target('a'), target('b')] });
    const [a, b] = f.state.clients;
    b.editing = true;
    if (failure !== 'mount') f.state.stamp++;
    if (failure === 'stat') f.state.statFailure = true;
    if (failure === 'editing') a.editFailure = true;
    if (failure === 'remove-script') a.sendFailure = 'Page.removeScriptToEvaluateOnNewDocument';
    if (failure === 'mount') a.mountFailure = true;
    await f.tick();
    assert.equal(a.closes, 0);
    assert.equal(b.closes, 0);
    assert.equal(f.status.connections, 2);
    assert.ok(f.status.message);
    f.state.statFailure = a.editFailure = a.mountFailure = false;
    a.sendFailure = null;
    await f.tick();
    assert.equal(f.status.message, '');
    assert.equal(a.closes, failure === 'mount' ? 0 : 1);
    assert.equal(b.closes, 0);
  });
}

test('disconnected target reconnects; missing UI remounts without reconnecting a healthy target', async t => {
  const f = await hostFixture(t, { targets: [target('a'), target('b')] });
  const [a, b] = f.state.clients;
  a.connected = false;
  b.mounted = false;
  await f.tick();
  assert.equal(a.closes, 1);
  assert.equal(b.closes, 0);
  assert.equal(f.status.connections, 2);
  assert.equal(b.calls.filter(call => call.expression?.startsWith('globalThis.__fixtureConfig')).length, 2);
});

test('stop waits for an in-flight attach and releases its client and installed script', async t => {
  let release;
  const evaluateGate = new Promise(resolve => { release = resolve; });
  const f = await hostFixture(t, { evaluateGate });
  t.after(release);
  const stopped = f.integration.stop();
  assert.equal(f.integration.stop(), stopped);
  assert.equal(f.state.releases, 0);
  release();
  await stopped;
  assert.equal(f.state.releases, 1);
  assert.equal(f.state.clients[0].closes, 1);
  assert.ok(f.state.clients[0].calls.some(call => call.method === 'Page.removeScriptToEvaluateOnNewDocument'));
  assert.equal(f.status.state, 'stopped');
});

test('metadata failure throws, skips report generation, and reaches the bridge as an error', async t => {
  const f = await hostFixture(t, { metaResult: { ok: false, error: 'fixture save rejected' } });
  const before = f.state.reportCalls;
  assert.throws(() => f.api.nativeTool('set_account_meta', { email: 'fixture@example.invalid' }, f.ledgerDir), /fixture save rejected/);
  assert.equal(f.state.reportCalls, before);
  const client = f.state.clients[0];
  client.emit({ method: 'Runtime.executionContextCreated', params: { context: { id: 7, origin: 'https://localhost:1234', auxData: { isDefault: true } } } });
  client.emit({ method: 'Runtime.bindingCalled', params: {
    name: '__quotaSplitRequest', executionContextId: 7,
    payload: JSON.stringify({ nonce: client.config.nonce, id: 'request-1', method: 'set_account_meta', args: { email: 'fixture@example.invalid' } }),
  } });
  const replyCall = client.calls.find(call => call.expression?.startsWith('window.__quotaSplitNative?.reply('));
  const reply = JSON.parse(replyCall.expression.slice('window.__quotaSplitNative?.reply('.length, -1));
  assert.equal(reply.error, 'fixture save rejected');
  assert.equal(reply.id, 'request-1');
  assert.ok(!Object.hasOwn(reply, 'result'));
  assert.equal(f.state.reportCalls, before);
  f.state.metaResult = { ok: false };
  assert.throws(() => f.api.nativeTool('set_account_meta', { email: 'fixture@example.invalid' }, f.ledgerDir), /Failed to save/);
  f.state.metaFailure = 'storage locked';
  assert.throws(() => f.api.nativeTool('set_account_meta', { email: 'fixture@example.invalid' }, f.ledgerDir), /storage locked/);
});

test('successful metadata save and refresh preserve the response contract and validation', async t => {
  const f = await hostFixture(t);
  const result = f.api.nativeTool('set_account_meta', { email: 'fixture@example.invalid', alias: 'fixture' }, f.ledgerDir);
  assert.equal(result.structuredContent.fixture, true);
  assert.equal(f.state.metaCalls, 1);
  assert.equal(f.api.nativeTool('refresh_quota_snapshot', {}, f.ledgerDir).structuredContent.fixture, true);
  assert.throws(() => f.api.nativeTool('set_account_meta', { email: '' }, f.ledgerDir), /Invalid account/);
  assert.throws(() => f.api.nativeTool('set_account_meta', { email: 'x', alias: [] }, f.ledgerDir), /Invalid alias/);
  assert.throws(() => f.api.nativeTool('anything', {}, f.ledgerDir), /Unsupported/);
  assert.throws(() => f.api.nativeTool('refresh_quota_snapshot', [], f.ledgerDir), /Invalid arguments/);
  assert.equal(f.state.metaCalls, 1);
});

async function cdpFixture(t, mode = 'open') {
  const timers = new Map();
  const sockets = [];
  class Socket {
    static OPEN = 1;
    readyState = 0;
    handlers = new Map();
    sent = [];
    closes = 0;
    constructor(url) {
      this.url = url;
      sockets.push(this);
      queueMicrotask(() => {
        if (mode === 'silent') return;
        this.readyState = mode === 'open' ? 1 : mode === 'close' ? 3 : 0;
        this.emit(mode);
      });
    }
    addEventListener(type, fn) {
      if (!this.handlers.has(type)) this.handlers.set(type, new Set());
      this.handlers.get(type).add(fn);
    }
    removeEventListener(type, fn) { this.handlers.get(type)?.delete(fn); }
    emit(type, data = {}) { for (const fn of [...(this.handlers.get(type) || [])]) fn(data); }
    close() { this.closes++; this.readyState = 2; } // No close event: cleanup must be immediate.
    send(value) { if (this.sendFailure) throw new Error('socket send failed'); this.sent.push(JSON.parse(value)); }
    reply(result, error) { this.emit('message', { data: JSON.stringify({ id: this.sent.at(-1).id, result, error }) }); }
  }
  const api = await load('native-cdp', {
    'node:fs/promises': {
      stat: () => assert.fail('Unexpected discovery stat'),
      readFile: () => assert.fail('Unexpected discovery read'),
    },
    'node:path': { join: path.join }, 'node:os': { homedir: () => '/virtual' },
  }, {
    WebSocket: Socket,
    setTimeout(fn, ms) { const token = {}; timers.set(token, { fn, ms }); return token; },
    clearTimeout(token) { timers.delete(token); },
    process: { env: {} }, fetch: () => assert.fail('Unexpected network access'),
  });
  t.after(() => assert.equal(timers.size, 0, 'All CDP timers must be cleared'));
  return {
    api, sockets, timers,
    fire(ms) { for (const [token, timer] of [...timers]) if (timer.ms === ms) { timers.delete(token); timer.fn(); } },
    async connect() { const client = await api.connectCdp('ws://localhost:1234/devtools/page/fixture'); t.after(() => client.close()); return client; },
  };
}

for (const mode of ['error', 'close', 'silent']) {
  test(`CDP handshake ${mode} rejects and clears its timeout`, async t => {
    const f = await cdpFixture(t, mode);
    const pending = f.api.connectCdp('ws://localhost:1234/fixture');
    const rejected = assert.rejects(pending, /CDP (connection failed|disconnected before opening|connection timeout)/);
    if (mode === 'silent') f.fire(4000);
    await rejected;
    assert.equal(f.timers.size, 0);
    assert.equal(f.sockets[0].closes, mode === 'close' ? 0 : 1);
    assert.equal(f.sockets[0].handlers.get('open').size, 0);
  });
}

test('CDP rejects non-loopback destinations before opening a socket', async t => {
  const f = await cdpFixture(t);
  for (const url of ['ws://example.com/x', 'wss://localhost/x', 'http://localhost/x', 'ws://name:pw@localhost/x']) {
    await assert.rejects(f.api.connectCdp(url), /Only loopback/);
  }
  assert.equal(f.sockets.length, 0);
  await f.connect();
  assert.equal(f.sockets[0].url, 'ws://127.0.0.1:1234/devtools/page/fixture');
});

test('malformed messages and throwing event subscribers cannot break pending CDP responses', async t => {
  const f = await cdpFixture(t);
  const client = await f.connect();
  const socket = f.sockets[0];
  let observed = 0;
  client.onEvent(() => { throw new Error('subscriber failed'); });
  client.onEvent(() => { observed++; });
  const pending = client.send('Runtime.enable');
  for (const data of ['{', 'null', '42']) socket.emit('message', { data });
  socket.emit('message', { data: JSON.stringify({ method: 'Runtime.executionContextsCleared' }) });
  assert.equal(observed, 1);
  socket.reply({ enabled: true });
  assert.equal((await pending).enabled, true);
  assert.equal(f.timers.size, 0);
});

test('synchronous send/serialization failures clear requests and allow later requests', async t => {
  const f = await cdpFixture(t);
  const client = await f.connect();
  const socket = f.sockets[0];
  socket.sendFailure = true;
  await assert.rejects(client.send('Runtime.enable'), /socket send failed/);
  assert.equal(f.timers.size, 0);
  socket.sendFailure = false;
  const params = {}; params.circular = params;
  await assert.rejects(client.send('Runtime.evaluate', params), /circular/i);
  assert.equal(f.timers.size, 0);
  const pending = client.send('Page.enable'); socket.reply({ ok: true });
  assert.equal((await pending).ok, true);
});

for (const action of ['close', 'remote-close', 'error', 'timeout']) {
  test(`CDP ${action} settles pending requests without leaking timers`, async t => {
    const f = await cdpFixture(t);
    const client = await f.connect();
    const socket = f.sockets[0];
    const rejected = assert.rejects(client.send('Runtime.enable'), /CDP (disconnected|timeout)/);
    if (action === 'close') { client.close(); client.close(); assert.equal(socket.closes, 1); }
    if (action === 'remote-close') { socket.readyState = 3; socket.emit('close'); }
    if (action === 'error') socket.emit('error');
    if (action === 'timeout') f.fire(10000);
    await rejected;
    assert.equal(f.timers.size, 0);
    if (action !== 'timeout') {
      assert.equal(client.connected, false);
      await assert.rejects(client.send('Page.enable'), /CDP disconnected/);
    }
  });
}

test('CDP evaluate preserves context and propagates protocol/runtime errors', async t => {
  const f = await cdpFixture(t);
  const client = await f.connect();
  const socket = f.sockets[0];
  const evaluated = client.evaluate('1 + 1', 7);
  assert.equal(socket.sent.at(-1).params.contextId, 7);
  socket.reply({ result: { value: 2 } });
  assert.equal(await evaluated, 2);
  const rejected = assert.rejects(client.evaluate('throw Error()'), /fixture runtime/);
  socket.reply({ exceptionDetails: { exception: { description: 'fixture runtime' } } });
  await rejected;
  const protocolRejected = assert.rejects(client.send('Page.enable'), /fixture protocol/);
  socket.reply(undefined, { message: 'fixture protocol' });
  await protocolRejected;
});
