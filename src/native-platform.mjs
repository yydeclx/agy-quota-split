import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { resolve } from 'node:path';

// Return a release function to the owner, or null to a waiting MCP process.
export async function acquireNativeMutex(ledgerDir, platform = process.platform) {
  if (platform === 'win32') {
    const key = createHash('sha256').update(ledgerDir.toLowerCase()).digest('hex').slice(0, 16);
    const pipe = createServer(socket => socket.destroy());
    try {
      pipe.listen('\\\\.\\pipe\\agy-quota-split-' + key).unref();
      await once(pipe, 'listening');
    } catch (error) {
      if (error.code === 'EADDRINUSE') return null;
      throw error;
    }
    return () => new Promise(done => pipe.close(done));
  }

  // No Unix socket path limit, stale PID checks, or unlink/rebind race. The
  // lock belongs to the open connection and is released even on process death.
  // Keep the empty file in place: deleting it could let peers lock two inodes.
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  mkdirSync(ledgerDir, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(resolve(ledgerDir, '.native-overlay.lock'));
  try {
    lock.exec('BEGIN IMMEDIATE');
  } catch (error) {
    lock.close();
    if ((error.errcode & 0xff) === 5) return null; // SQLITE_BUSY
    throw error;
  }
  return () => lock.close();
}
