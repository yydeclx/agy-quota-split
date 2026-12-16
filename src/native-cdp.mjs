import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';

export async function discoverTargets() {
  const base = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
  const port = Number((await readFile(join(base, 'Antigravity', 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid local debug port');
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) });
  if (!response.ok) throw new Error(`Debug discovery: ${response.status}`);
  return (await response.json()).filter(target => {
    try {
      const url = new URL(target.url);
      return target.type === 'page' && ['https:', 'http:'].includes(url.protocol)
        && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
        && !url.username && !url.password;
    } catch { return false; }
  });
}

export async function connectCdp(url) {
  const address = new URL(url);
  if (address.protocol !== 'ws:' || !['127.0.0.1', 'localhost', '[::1]'].includes(address.hostname)) throw new Error('Only loopback CDP is allowed');
  const socket = new WebSocket(url);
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
