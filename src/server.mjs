import { createArchiveGuard } from './archive-guard.mjs';
import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startNativeIntegration, VERSION } from './native-host.mjs';
import { createResetMonitor } from './reset-monitor.mjs';
import { createWeeklyActivationMonitor } from './weekly-activation.mjs';
import {
  buildQuotaReport,
  formatSummaryText,
  setAccountMeta,
  syncLedger,
  getArchiveStamp,
  defaultLedgerDataDir,
  defaultPowertoolsDataDir
} from './engine.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const APP_URI = 'ui://quota-split/panel.html';
const APP_MIME = 'text/html;profile=mcp-app';
const IDLE_CHECK_INTERVAL_MS = 5_000;

let ledgerDir = defaultLedgerDataDir();
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  if (arg === '--data-dir' && process.argv[i + 1]) {
    ledgerDir = process.argv[++i];
  } else if (arg.startsWith('--data-dir=')) {
    ledgerDir = arg.slice('--data-dir='.length);
  }
}

const htmlPath = process.env.QUOTA_SPLIT_APP_HTML || join(__dirname, '..', 'dist', 'app.html');
const resetMonitor = process.env.QUOTA_SPLIT_RESET_MONITOR === '0' ? null : createResetMonitor({ ledgerDir });
const weeklyActivation = createWeeklyActivationMonitor({ ledgerDir });
let activationReport, activationStamp, nextQuotaRead = 0, activationError = '';

function updateActivation(report, publicEvent) {
  try {
    weeklyActivation.update(report, publicEvent);
    activationError = '';
  } catch (error) {
    if (activationError !== error.message) process.stderr.write(`[weekly activation] ${error.message}\n`);
    activationError = error.message;
  }
}

const resetService = {
  refresh: () => resetMonitor?.refresh() || Promise.resolve(),
  addToReport(report, filtered = false) {
    if (resetMonitor) report.publicReset = resetMonitor.snapshot();
    if (!filtered) {
      activationReport = report;
      updateActivation(report, report.publicReset?.latest);
    }
    return weeklyActivation.decorate(report);
  },
  confirmActivation(report, args) {
    if (typeof args.email !== 'string' || !args.email.trim() || args.email.length > 320 ||
        typeof args.id !== 'string' || !args.id || args.id.length > 2000) {
      throw new Error('缺少有效的账号或重置状态，请刷新后再确认');
    }
    resetService.addToReport(report);
    weeklyActivation.confirm(args.email.trim().toLowerCase(), args.id);
    return weeklyActivation.decorate(report);
  },
  peekNotice: () => weeklyActivation.peekNotice() || resetMonitor?.peekNotice(),
  consumeNotice(notice) {
    if (notice.type === 'weekly-account' || notice.type === 'weekly-all') {
      weeklyActivation.consumeNotice(notice);
      const publicNotice = resetMonitor?.peekNotice();
      if (notice.type === 'weekly-all' && publicNotice?.type === 'reset' && publicNotice.id === notice.id) {
        resetMonitor.consumeNotice(publicNotice);
      }
    } else resetMonitor?.consumeNotice(notice);
  }
};
const nativeIntegration = process.env.QUOTA_SPLIT_NATIVE === '0' ? null : startNativeIntegration({ ledgerDir, resetMonitor: resetService });

function checkWeeklyActivation() {
  const now = Date.now();
  if (now >= nextQuotaRead) {
    nextQuotaRead = now + 60_000;
    // Rebuild the usage report only when PowerTools has a different local sample or roster.
    const accounts = statSync(join(defaultPowertoolsDataDir(), 'accounts.json'), { throwIfNoEntry: false });
    const stamp = `${getArchiveStamp()}:${accounts?.mtimeMs || 0}:${accounts?.size || 0}`;
    if (stamp !== activationStamp) {
      activationReport = archiveGuard.run(() => buildQuotaReport({ ledgerDir }));
      activationStamp = stamp;
    }
  }
  updateActivation(activationReport, resetMonitor?.snapshot().latest);
}

function tickResetChecks() {
  try {
    checkWeeklyActivation();
  } catch (error) {
    process.stderr.write(`[weekly quota sample] ${error.message}\n`);
  }
  if (resetMonitor) void resetMonitor.refresh().then(() => updateActivation(activationReport, resetMonitor.snapshot().latest));
}

const resetTimer = setInterval(tickResetChecks, 15_000);
resetTimer.unref();
function stop() {
  clearInterval(resetTimer);
  clearInterval(idleTimer);
  checkIdleArchive();
  resetMonitor?.stop();
  return nativeIntegration?.stop() || Promise.resolve();
}
process.stdin.on('end', () => { void stop(); });
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => { void stop().finally(() => process.exit(0)); });
}

function addResetStatus(report, allowNotice = false, filtered = false) {
  resetService.addToReport(report, filtered);
  if (allowNotice && !nativeIntegration?.connected) {
    const notice = resetService.peekNotice();
    if (notice) {
      resetService.consumeNotice(notice);
      report.publicResetNotice = notice;
    }
  }
  return report;
}

function readAppHtml() {
  return readFileSync(htmlPath, 'utf8');
}

// Check both PowerTools inputs outside the invocation lifecycle.
const archiveGuard = createArchiveGuard(getArchiveStamp, () => syncLedger({ ledgerDir }));
function checkIdleArchive() {
  try { archiveGuard.check(); }
  catch (error) { process.stderr.write(`[quota archive] ${error.message}\n`); }
}
checkIdleArchive();
tickResetChecks();
const idleTimer = setInterval(checkIdleArchive, IDLE_CHECK_INTERVAL_MS);
idleTimer.unref();

const TOOLS = [
  {
    name: 'open_quota_panel',
    title: '拼车额度',
    description: '打开拼车额度面板，按账号查看 5 小时与周额度的本人消耗、并发他人和空窗他人估算。',
    inputSchema: {
      type: 'object',
      properties: {
        email: {
          type: 'string',
          description: '可选，只查看指定 Google 账号邮箱'
        }
      }
    },
    _meta: {
      ui: {
        resourceUri: APP_URI
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: '拼车额度' },
          { type: 'global', title: '拼车额度' }
        ]
      }
    }
  },
  {
    name: 'refresh_quota_snapshot',
    title: '刷新拼车额度',
    description: '重新读取本地 Agy PowerTools 采样，估算本人消耗、并发他人和空窗他人。',
    inputSchema: {
      type: 'object',
      properties: {
        email: {
          type: 'string',
          description: '可选，只筛选指定 Google 账号邮箱'
        },
        refreshReset: { type: 'boolean' },
        showNotice: { type: 'boolean' }
      }
    },
    _meta: {
      ui: {
        visibility: ['app', 'model']
      }
    }
  },
  {
    name: 'confirm_weekly_activation',
    title: '确认周额度已激活',
    description: '记录账号已在其他设备激活，并开始本地估算的周额度倒计时。',
    inputSchema: {
      type: 'object',
      properties: { email: { type: 'string' }, id: { type: 'string' } },
      required: ['email', 'id']
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'set_account_meta',
    title: '保存账号备注与续费日期',
    description: '为拼车账号设置备注名、月费与到期日，保存在本地独立账本中。',
    inputSchema: {
      type: 'object',
      properties: {
        email: { type: 'string' },
        alias: { type: 'string' },
        monthlyFee: { type: ['number', 'string', 'null'] },
        renewDate: { type: 'string' }
      },
      required: ['email']
    },
    _meta: {
      ui: {
        visibility: ['app']
      }
    }
  }
];

const RESOURCES = [
  {
    uri: APP_URI,
    name: '拼车额度',
    description: '拼车额度的本人消耗、并发他人和空窗他人估算',
    mimeType: APP_MIME,
    _meta: {
      ui: {
        prefersBorder: false
      }
    }
  }
];

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;

  try {
    if (method === 'initialize') {
      const protocolVersion = params?.protocolVersion || '2024-11-05';
      return sendResult(id, {
        protocolVersion,
        capabilities: {
          tools: {},
          resources: {}
        },
        serverInfo: {
          name: 'agy-quota-split',
          version: VERSION
        }
      });
    }

    if (method === 'ping') {
      return sendResult(id, {});
    }

    if (method === 'tools/list') {
      return sendResult(id, { tools: TOOLS });
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const args = params?.arguments || {};
      if (toolName === 'open_quota_panel' || toolName === 'refresh_quota_snapshot') {
        const emailFilter = typeof args.email === 'string' ? args.email.trim() : '';
        if (toolName === 'refresh_quota_snapshot' && args.refreshReset === true) await resetMonitor?.refresh();
        else if (resetMonitor) void resetMonitor.refresh();
        const report = archiveGuard.run(() => buildQuotaReport({
          ledgerDir,
          emailFilter
        }));
        return sendResult(id, {
          content: [{ type: 'text', text: formatSummaryText(report) }],
          structuredContent: addResetStatus(report, toolName === 'refresh_quota_snapshot' && args.showNotice === true, Boolean(emailFilter))
        });
      }
      if (toolName === 'set_account_meta' || toolName === 'set_account_alias') {
        const saved = setAccountMeta({
          email: typeof args.email === 'string' ? args.email : '',
          alias: args.alias,
          monthlyFee: args.monthlyFee,
          renewDate: args.renewDate,
          ledgerDir
        });
        if (!saved.ok) return sendError(id, -32602, '账号不能为空，保存失败');
        const report = archiveGuard.run(() => buildQuotaReport({ ledgerDir }));
        return sendResult(id, {
          content: [{ type: 'text', text: '已保存账号信息。' }],
          structuredContent: addResetStatus(report)
        });
      }
      if (toolName === 'confirm_weekly_activation') {
        const report = archiveGuard.run(() => buildQuotaReport({ ledgerDir }));
        return sendResult(id, {
          content: [{ type: 'text', text: '已确认激活，开始估算周额度倒计时。' }],
          structuredContent: resetService.confirmActivation(report, args)
        });
      }
      return sendError(id, -32601, `Unknown tool: ${toolName}`);
    }

    if (method === 'resources/list') {
      return sendResult(id, { resources: RESOURCES });
    }

    if (method === 'resources/read') {
      const uri = params?.uri;
      if (uri === APP_URI) {
        const html = readAppHtml();
        return sendResult(id, {
          contents: [
            {
              uri: APP_URI,
              mimeType: APP_MIME,
              text: html,
              _meta: {
                ui: {
                  prefersBorder: false
                }
              }
            }
          ]
        });
      }
      return sendError(id, -32602, `Unknown resource URI: ${uri}`);
    }

    return sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    return sendError(id, -32603, err instanceof Error ? err.message : String(err));
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  let newlineIdx;
  while ((newlineIdx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, newlineIdx).trim();
    buffer = buffer.slice(newlineIdx + 1);
    if (!line) continue;
    try {
      void handleMessage(JSON.parse(line));
    } catch {}
  }
});
