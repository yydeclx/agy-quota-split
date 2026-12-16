import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildQuotaReport } from '../src/engine.mjs';
import { readQuotaSnapshots, mergeQuotaSnapshot } from '../src/quota-snapshots.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'quota-snapshots-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const powertoolsDir = join(root, 'source'), ledgerDir = join(root, 'ledger');
  mkdirSync(powertoolsDir); mkdirSync(ledgerDir);
  return { powertoolsDir, ledgerDir, now: Date.now() };
}
function snapshot(f, buckets, sampledAtMs = f.now) {
  writeFileSync(join(f.powertoolsDir, 'accounts.json'), JSON.stringify({activeId: 'a', accounts: [
    { id: 'a', email: 'new@example.test', syncedAtMs: sampledAtMs, refreshToken: 'PRIVATE-TEST-ONLY', groups: [{buckets}] }
  ]}));
}
const full = bucketId => ({bucketId, remainingFraction: 1, resetTimeMs: null});

test('provisional readings beat older account snapshots and stay replaceable', t => {
  const f = fixture(t), resetTimeMs = f.now + 600_000, bucketId = 'gemini-weekly';
  snapshot(f, [{ bucketId, resetTimeMs, remainingFraction: .8 }], f.now - 60_000);
  const cp = { atMs: f.now - 120_000, fraction: .99, observedRequests: 0, observedTokens: 0, observedCost: 0 };
  const read = fraction => {
    writeFileSync(join(f.powertoolsDir, 'quota-samples.json'), JSON.stringify([{
      id: 'new@example.test::' + bucketId, resetTimeMs, checkpoints: [cp],
      pendingCheckpoint: { ...cp, atMs: f.now, fraction }
    }]));
    return buildQuotaReport(f).accounts[0].pools[0].weekly;
  };
  assert.equal(read(.95).remainingFraction, .95);
  assert.equal(read(.96).remainingFraction, .96);
  const cycle = Object.values(JSON.parse(readFileSync(join(f.ledgerDir, 'ledger.json'))).cycles)[0];
  assert.equal(cycle.points.length, 1);
  assert.equal(cycle.pending.fraction, .96);
});

test('full Claude/GPT quotas without reset/history are visible, not fabricated ledger cycles', t => {
  const f = fixture(t); snapshot(f, [full('3p-weekly'), full('3p-5h')]);
  const report = buildQuotaReport(f), a = report.accounts[0], p = a.pools[0];
  assert.equal(a.isActive, true); assert.equal(report.activeEmail, a.email);
  assert.equal(p.pool, 'claude');
  for (const q of [p.weekly, p.fiveHour]) {
    assert.equal(q.remainingFraction, 1); assert.equal(q.resetTimeMs, null);
    assert.equal(q.isExpired, false); assert.equal(q.cycleLocalRequests, null);
    assert.equal(q.selfFraction + q.otherFraction + q.unknownFraction, 0);
    assert.equal(q.snapshotOnly, true);
  }
  assert.deepEqual(p.previousWeeklies, []);
  assert.deepEqual(JSON.parse(readFileSync(join(f.ledgerDir, 'ledger.json'))).cycles, {});
  assert.ok(!JSON.stringify(report).includes('PRIVATE-TEST-ONLY'));
  assert.ok(!JSON.stringify(readQuotaSnapshots(f.powertoolsDir)).includes('refreshToken'));
});

test('missing quota bucket and null fraction remain missing, never become zero or 100%', t => {
  const f = fixture(t); snapshot(f, [full('3p-weekly'), {bucketId:'3p-5h',remainingFraction:null}, null]);
  const p = buildQuotaReport(f).accounts[0].pools[0];
  assert.equal(p.weekly.remainingFraction, 1); assert.equal(p.fiveHour, null);
});

test('snapshot usage without historical counters is unknown, not self/other', t => {
  const f = fixture(t); snapshot(f, [{bucketId:'3p-weekly',remainingFraction:.6,resetTimeMs:null}]);
  const q = buildQuotaReport(f).accounts[0].pools[0].weekly;
  assert.equal(q.unknownFraction, .4); assert.equal(q.selfFraction + q.otherFraction, 0);
  assert.equal(q.estimatedSelfFraction, null); assert.equal(q.hasSurgeAlert, false);
});

test('snapshot freshness uses last fraction checkpoint, not compressed history lastAt', t => {
  const f = fixture(t), reset = f.now + 86400000;
  writeFileSync(join(f.powertoolsDir,'quota-samples.json'), JSON.stringify([
    {id:'new@example.test::3p-weekly',resetTimeMs:reset,lastAt:f.now+1000,checkpoints:[
      {atMs:f.now-60000,fraction:.8,observedRequests:0,observedTokens:0,observedCost:0}
    ]}
  ]));
  snapshot(f,[{bucketId:'3p-weekly',remainingFraction:.79,resetTimeMs:reset}]);
  let q = buildQuotaReport(f).accounts[0].pools[0].weekly;
  assert.equal(q.remainingFraction,.79); assert.ok(Math.abs(q.unknownFraction-.01)<1e-10);
  snapshot(f,[{bucketId:'3p-weekly',remainingFraction:.5,resetTimeMs:reset}],f.now-120000);
  q = buildQuotaReport(f).accounts[0].pools[0].weekly;
  assert.equal(q.remainingFraction,.8);
});

test('new full snapshot replaces expired cycle, old snapshot cannot replace fresh cycle', () => {
  const now=Date.now(), existing={remainingFraction:.2,resetTimeMs:now-1000,lastAtMs:now-2000,fractionAtMs:now-2000};
  const fresh=mergeQuotaSnapshot(existing,full('3p-5h'),{email:'new@example.test',sampledAtMs:now},now);
  assert.equal(fresh.remainingFraction,1); assert.equal(fresh.resetTimeMs,null); assert.equal(fresh.isExpired,false);
  const old=mergeQuotaSnapshot(existing,full('3p-5h'),{email:'new@example.test',sampledAtMs:now-3000},now);
  assert.equal(old,existing);
});

test('corrupt accounts source fails before touching ledger', t => {
  const f=fixture(t);snapshot(f,[full('3p-weekly')]);buildQuotaReport(f);
  const path=join(f.ledgerDir,'ledger.json'), before=readFileSync(path,'utf8');
  writeFileSync(join(f.powertoolsDir,'accounts.json'),'{broken');
  assert.throws(()=>buildQuotaReport(f));assert.equal(readFileSync(path,'utf8'),before);
});

// Freshness regressions use the public report entrypoint and temporary sources.
const checkpoint = (atMs, fraction) => ({ atMs, fraction,
  observedRequests: 0, observedTokens: 0, observedCost: 0 });
function samples(f, bucketId, resetTimeMs, checkpoints, lastAt = checkpoints.at(-1).atMs) {
  writeFileSync(join(f.powertoolsDir, 'quota-samples.json'), JSON.stringify([
    { id: `new@example.test::${bucketId}`, resetTimeMs, lastAt, checkpoints }
  ]));
}
function reportedCycle(f, slot) {
  const report = buildQuotaReport(f);
  const q = report.accounts.find(a => a.email === 'new@example.test')?.pools
    .find(p => p.pool === 'claude')?.[slot];
  assert.ok(q, 'fixture must produce the requested cycle');
  return q;
}

for (const [bucketId, slot] of [['3p-weekly', 'weekly'], ['3p-5h', 'fiveHour']]) {
  test(`${bucketId}: unchanged valid checkpoint keeps its timestamp through compaction and resync`, t => {
    const f = fixture(t), reset = f.now + 86400000;
    const first = f.now - 180000, middle = f.now - 120000, latest = f.now - 60000;
    samples(f, bucketId, reset, [checkpoint(first, .8), checkpoint(latest, .8),
      checkpoint(f.now, null)], f.now + 1000);
    snapshot(f, [{ bucketId, remainingFraction: .5, resetTimeMs: reset }], middle);
    let q = reportedCycle(f, slot);
    assert.equal(q.remainingFraction, .8, 'older snapshot must not override a later unchanged observation');
    assert.equal(q.fractionAtMs, latest, 'null fraction and heartbeat cannot advance the valid observation clock');
    const ledger = JSON.parse(readFileSync(join(f.ledgerDir, 'ledger.json')));
    const saved = Object.values(ledger.cycles)[0];
    assert.equal(saved.fractionAtMs, latest, 'observation clock must survive ledger persistence');

    // Next source read has only an older checkpoint: persisted observation time
    // still protects the newer confirmation, even after duplicate compaction.
    samples(f, bucketId, reset, [checkpoint(first, .8)]);
    q = reportedCycle(f, slot);
    assert.equal(q.remainingFraction, .8);
    assert.equal(q.fractionAtMs, latest, 'resync cannot move the observation clock backwards');

    // A genuinely newer snapshot remains eligible even before the old heartbeat.
    snapshot(f, [{ bucketId, remainingFraction: .7, resetTimeMs: reset }], f.now - 30000);
    q = reportedCycle(f, slot);
    assert.equal(q.remainingFraction, .7);
    assert.equal(q.fractionAtMs, f.now - 30000);
    assert.ok(Math.abs(q.unknownFraction - .1) < 1e-10, 'new snapshot-only drop stays unknown');
  });

  for (const newerFirst of [true, false]) {
    test(`${bucketId}: accepted snapshot advances freshness and duplicate order ${newerFirst ? 'new-old' : 'old-new'} keeps newest`, t => {
      const f = fixture(t), reset = f.now + 86400000;
      samples(f, bucketId, reset, [checkpoint(f.now - 180000, .8)]);
      const newerTime = f.now - 60000, olderTime = f.now - 120000;
      snapshot(f, [{ bucketId, remainingFraction: .7, resetTimeMs: reset }], newerTime);
      let q = reportedCycle(f, slot);
      assert.equal(q.remainingFraction, .7);
      assert.equal(q.fractionAtMs, newerTime, 'adopted fraction timestamp must advance with its value');
      assert.equal(q.sampledAtMs, newerTime);

      const newer = { email: 'new@example.test', syncedAtMs: newerTime,
        groups: [{ buckets: [{ bucketId, resetTimeMs: reset, remainingFraction: .7 }] }] };
      const older = { email: ' NEW@example.test ', syncedAtMs: olderTime,
        groups: [{ buckets: [{ bucketId, resetTimeMs: reset, remainingFraction: .6 }] }] };
      writeFileSync(join(f.powertoolsDir, 'accounts.json'), JSON.stringify({
        accounts: newerFirst ? [newer, older] : [older, newer]
      }));
      q = reportedCycle(f, slot);
      assert.equal(q.remainingFraction, .7, 'normalized duplicate account order must not choose stale quota');
      assert.equal(q.fractionAtMs, newerTime);
      assert.equal(q.sampledAtMs, newerTime);
    });
  }

  for (const oldExpired of [true, false]) {
    test(`${bucketId}: fresh sync of ${oldExpired ? 'expired' : 'earlier active'} bucket cannot replace later cycle`, t => {
      const f = fixture(t), reset = f.now + 86400000;
      const oldReset = oldExpired ? f.now - 86400000 : f.now + 3600000;
      samples(f, bucketId, reset, [checkpoint(f.now - 60000, .8)]);
      snapshot(f, [{ bucketId, remainingFraction: .2, resetTimeMs: oldReset }], f.now);
      const q = reportedCycle(f, slot);
      assert.equal(q.resetTimeMs, reset, 'a smaller valid reset must not replace the later cycle');
      assert.equal(q.remainingFraction, .8);
      assert.equal(q.isExpired, false);
      assert.equal(q.fractionAtMs, f.now - 60000);
      assert.equal(q.quotaSource, 'samples');
    });
  }
}
