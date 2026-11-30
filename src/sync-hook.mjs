import { syncLedger } from './engine.mjs';

// Read stdin (hook contract) with a short safety timeout so the hook never hangs.
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { input += chunk; });

const run = () => {
  try {
    syncLedger();
  } catch {
    // Silent best-effort: never block agent execution.
  }
  process.stdout.write('{}\n');
  process.exit(0);
};

process.stdin.on('end', run);
setTimeout(run, 1500).unref();
