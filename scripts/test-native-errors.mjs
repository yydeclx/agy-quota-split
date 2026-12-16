// Run with: node scripts/test-native-errors.mjs
// Only the two source files are read. All engine, filesystem, network and timer
// dependencies inside the modules under test are replaced in an isolated VM.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { test } from 'node:test';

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

test('discover loopback HTTP and HTTPS desktop pages only', async () => {
  const pages = ['http://127.0.0.1:63413/c/test', 'https://localhost:1234/app', 'http://[::1]:1234/',
    'https://example.org/', 'http://127.0.0.1.example.org/', 'http://example.org@localhost/',
    'file://localhost/path', 'data:text/html,test', 'bad'].map(url => ({ type: 'page', url }));
  pages.push({ type: 'iframe', url: pages[0].url });
  const api = await load('native-cdp', {
    'node:fs/promises': { readFile: async () => '55555\r\n/devtools/browser/test' },
    'node:path': { join: path.join }, 'node:os': { homedir: () => '/virtual' },
  }, {
    process: { env: {} }, AbortSignal,
    fetch: async url => {
      assert.equal(url, 'http://127.0.0.1:55555/json/list');
      return { ok: true, json: async () => pages };
    },
  });
  assert.deepEqual(await api.discoverTargets(), pages.slice(0, 3));
});

async function hostFixture(t, options = {}) {
  const state = {
    targets: [target('a')], clients: [], statuses: [], intervals: new Set(), stamp: 1,
    metaResult: { ok: true }, reportCalls: 0, metaCalls: 0, ...options,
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
    'node:net': { createServer: () => ({
      once() {}, unref() {}, close() { state.mutexClosed = true; },
      listen(_name, callback) { queueMicrotask(callback); },
    }) },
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
    assert.ok(state.clients.every(client => !client.connected), 'Every acquired client must be closed');
  });
  await flush();
  return {
    state, api, integration, ledgerDir,
    async tick() { for (const callback of state.intervals) callback(); await flush(); },
    get status() { return state.statuses.at(-1); },
  };
}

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
  release();
  await stopped;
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
    constructor() {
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
    'node:fs/promises': { readFile: () => assert.fail('Unexpected discovery read') },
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
  for (const url of ['ws://example.com/x', 'wss://localhost/x', 'http://localhost/x']) {
    await assert.rejects(f.api.connectCdp(url), /Only loopback/);
  }
  assert.equal(f.sockets.length, 0);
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
