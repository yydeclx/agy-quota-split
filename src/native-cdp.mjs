import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';

function isLocalPath(value) {
  if (/[\x00-\x1f]/.test(value)) return false;
  if (process.platform !== 'win32') return /^\/(?![\\/])/.test(value);
  // Require a drive root and exclude UNC, device paths and alternate data streams.
  return /^[a-z]:[\\/]/i.test(value) && !/[<>:"|?*]/.test(value.slice(2));
}

async function portFile() {
  const file = process.env.ANTIGRAVITY_CDP_PORT_FILE || process.env.AGY_BROWSER_ACTIVE_PORT_FILE;
  if (file) {
    // An invalid explicit selection must never silently attach to another profile.
    if (!isLocalPath(file) || /[\\/](?:\.{1,2})?$/.test(file) || !(await stat(file)).isFile()) {
      throw new Error('Invalid local Antigravity CDP port file');
    }
    return file;
  }
  const { ANTIGRAVITY_USER_DATA_DIR, APPDATA } = process.env;
  const dir = ANTIGRAVITY_USER_DATA_DIR || (process.platform === 'darwin'
    ? join(homedir(), 'Library', 'Application Support', 'Antigravity')
    : join(APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Antigravity'));
  if (!isLocalPath(dir)) throw new Error('Invalid local Antigravity user data directory');
  return join(dir, 'DevToolsActivePort');
}

function isLoopback(url) {
  return ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && !url.username && !url.password;
}

// The panel sync tool also needs iframe targets. Only the overlay filters by page type.
export async function listDebugTargets() {
  const file = await portFile();
  const line = (await readFile(file, 'utf8')).split(/\r?\n/, 1)[0].trim();
  const port = Number(line);
  if (!/^\d{1,5}$/.test(line) || port < 1 || port > 65535) throw new Error('Invalid local debug port');
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(3000), redirect: 'error',
  });
  if (!response.ok) throw new Error(`Debug discovery: ${response.status}`);
  const targets = await response.json();
  if (!Array.isArray(targets)) throw new Error('Invalid local debug target list');
  return targets;
}

export async function discoverTargets() {
  return (await listDebugTargets()).filter(target => {
    try {
      const url = new URL(target.url);
      const debuggerUrl = new URL(target.webSocketDebuggerUrl);
      return target.type === 'page' && ['https:', 'http:'].includes(url.protocol) && isLoopback(url)
        && debuggerUrl.protocol === 'ws:' && isLoopback(debuggerUrl);
    } catch { return false; }
  });
}

export async function connectCdp(url) {
  const address = new URL(url);
  if (address.protocol !== 'ws:' || !isLoopback(address)) throw new Error('Only loopback CDP is allowed');
  if (address.hostname === 'localhost') address.hostname = '127.0.0.1';
  const socket = new WebSocket(address.href);
  const pending = new Map();
  const listeners = new Set();
  let sequence = 0;
  let closed = false;
  function rejectPending(error) {
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(error); }
    pending.clear();
  }
  function close() {
    if (closed) return;
    closed = true;
    rejectPending(new Error('CDP disconnected'));
    listeners.clear();
    try { socket.close(); } catch {}
  }
  socket.addEventListener('message', event => {
    if (closed) return;
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.id) {
      const request = pending.get(msg.id);
      if (!request) return;
      pending.delete(msg.id);
      clearTimeout(request.timer);
      msg.error ? request.reject(new Error(msg.error.message)) : request.resolve(msg.result);
    } else {
      for (const listener of listeners) {
        try { listener(msg); } catch {}
      }
    }
  });
  socket.addEventListener('close', () => {
    closed = true;
    rejectPending(new Error('CDP disconnected'));
    listeners.clear();
  });
  socket.addEventListener('error', close);
  await new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeEventListener('open', opened);
      socket.removeEventListener('error', failed);
      socket.removeEventListener('close', disconnected);
    };
    const opened = () => { cleanup(); resolve(); };
    const fail = message => { cleanup(); close(); reject(new Error(message)); };
    const failed = () => fail('CDP connection failed');
    const disconnected = () => fail('CDP disconnected before opening');
    const timer = setTimeout(() => fail('CDP connection timeout'), 4000);
    socket.addEventListener('open', opened);
    socket.addEventListener('error', failed);
    socket.addEventListener('close', disconnected);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    if (closed || socket.readyState !== WebSocket.OPEN) return reject(new Error('CDP disconnected'));
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 10000);
    pending.set(id, { resolve, reject, timer });
    try { socket.send(JSON.stringify({ id, method, params })); }
    catch (error) { pending.delete(id); clearTimeout(timer); reject(error); }
  });
  return {
    send, onEvent: fn => listeners.add(fn), close,
    get connected() { return !closed && socket.readyState === WebSocket.OPEN; },
    async evaluate(expression, contextId) {
      const result = await send('Runtime.evaluate', { expression, ...(contextId ? { contextId } : {}), returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result?.value;
    }
  };
}
