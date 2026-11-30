import { mkdirSync, readFileSync, writeFileSync, readdirSync, unlinkSync, openSync, closeSync, fsyncSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Windows readers can briefly hold a delete-sharing handle during rename/unlink.
// Retry only transient file-busy errors, with a fixed bound; permissions still fail.
function retryBusyFile(operation) {
  const deadline = Date.now() + 1000;
  for (;;) {
    try { return operation(); }
    catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY', 'EEXIST'].includes(error.code) || Date.now() >= deadline) throw error;
      pause(5);
    }
  }
}

export function readJson(file, fallback, validate = () => true) {
  let text;
  try { text = retryBusyFile(() => readFileSync(file, 'utf8'));  }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
  let value;
  try { value = JSON.parse(text); }
  catch (cause) { throw new Error(`无法解析 ${file}，原文件已保留`, { cause }); }
  if (!validate(value)) throw new Error(`数据结构无效：${file}，原文件已保留`);
  return value;
}

export function readLedger(file) {
  return readJson(file, { version: 2, updatedAtMs: 0, cycles: {}, accountMeta: {} }, value =>
    isRecord(value) && isRecord(value.cycles) &&
    (value.accountMeta === undefined || isRecord(value.accountMeta)) &&
    (value.aliases === undefined || isRecord(value.aliases)) &&
    Object.values(value.cycles).every(c => isRecord(c) && Array.isArray(c.points) && Number.isFinite(c.resetTimeMs)));
}

function processExited(pid) {
  try { process.kill(pid, 0); return false; }
  catch (error) { return error.code === 'ESRCH'; }
}

export function withLedgerLock(file, action, timeoutMs = 5000) {
  // Lamport bakery protocol: every contender owns a unique ticket. Recovery never
  // unlinks a shared lock, so it cannot accidentally remove a new writer's lock.
  const directory = `${file}.locks`;
  mkdirSync(directory, { recursive: true });
  const id = randomUUID();
  const ticket = join(directory, `${id}.json`);
  const numberFile = join(directory, `${id}.number`);
  const owner = { id, pid: process.pid };
  const deadline = Date.now() + timeoutMs;
  const peers = () => readdirSync(directory).filter(name => name.endsWith('.json')).flatMap(name => {
    const value = readJson(join(directory, name), null);
    // A ticket may disappear after listing when its owner releases it.
    if (!value) return [];
    if (typeof value.id !== 'string' || !Number.isInteger(value.pid) || value.pid <= 0) {
      throw new Error(`账本锁票据无效：${join(directory, name)}`);
    }
    if (value.id === id || processExited(value.pid)) return [];
    const number = readJson(join(directory, `${value.id}.number`), null,
      n => Number.isSafeInteger(n) && n > 0);
    return [{ ...value, choosing: number === null, number: number || 0 }];
  });
  try {
    // Atomic publication keeps partial JSON invisible to all other contenders.
    writeJsonAtomic(ticket, owner);
    owner.number = 1 + Math.max(0, ...peers().map(peer => peer.number));
    if (!Number.isSafeInteger(owner.number)) throw new Error('账本锁票据编号超出范围');
    // Separate immutable files avoid replacing a ticket while Windows peers read it.
    writeJsonAtomic(numberFile, owner.number);
    while (peers().some(peer => peer.choosing || peer.number < owner.number ||
        (peer.number === owner.number && peer.id < id))) {
      if (Date.now() >= deadline) throw new Error(`账本正被另一进程使用，请稍后重试：${directory}`);
      pause(25);
    }
    return action();
  } finally {
    // Only this invocation can delete its own ticket. Dead tickets are ignored,
    // not reclaimed, and cannot race with a newly published owner.
    try { retryBusyFile(() => unlinkSync(ticket)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    try { retryBusyFile(() => unlinkSync(numberFile)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

export function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let fd;
  try {
    fd = openSync(tmp, 'wx');
    writeFileSync(fd, JSON.stringify(data, null, 2), 'utf8');
    fsyncSync(fd);
    closeSync(fd); fd = undefined;
    retryBusyFile(() => renameSync(tmp, file));
  } finally {
    if (fd !== undefined) closeSync(fd);
    try { unlinkSync(tmp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
