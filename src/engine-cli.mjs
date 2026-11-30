import { buildQuotaReport, setAccountMeta, defaultLedgerDataDir } from './engine.mjs';

const args = process.argv.slice(2);
const cmd = args[0] || 'report';
const ledgerDir = process.env.QUOTA_SPLIT_DATA_DIR || defaultLedgerDataDir();

try {
  if (cmd === 'meta') {
    const email = args[1] || '';
    const alias = args[2] || '';
    const feeRaw = args[3] || '';
    const renewDate = args[4] || '';
    const saved = setAccountMeta({
      email,
      alias,
      monthlyFee: feeRaw === '' ? null : Number(feeRaw),
      renewDate,
      ledgerDir
    });
    if (!saved.ok) throw new Error("账号不能为空，保存失败");
  }
  const report = buildQuotaReport({ ledgerDir });
  process.stdout.write(JSON.stringify(report));
} catch (err) {
  process.stderr.write(String(err && err.stack ? err.stack : err));
  process.exit(1);
}
