import { createArchiveGuard } from './archive-guard.mjs';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startNativeIntegration } from './native-host.mjs';
import {
  buildQuotaReport,
  formatSummaryText,
  setAccountMeta,
  syncLedger,
  getSamplesMtimeMs,
  defaultLedgerDataDir
} from './engine.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const APP_URI = 'ui://quota-split/panel.html';
const APP_MIME = 'text/html;profile=mcp-app';
const IDLE_CHECK_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes ultra-light mtime check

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
const nativeIntegration = process.env.QUOTA_SPLIT_NATIVE === '0' ? null : startNativeIntegration({ ledgerDir });
process.stdin.on('end', () => { void nativeIntegration?.stop(); });
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => { void (nativeIntegration?.stop() || Promise.resolve()).finally(() => process.exit(0)); });
}

function readAppHtml() {
  return readFileSync(htmlPath, 'utf8');
}

// Ultra-lightweight idle archive guard (#4):
// Checks quota-samples.json mtime every 5 minutes inside the already-running MCP server.
// Zero extra background processes; skips disk reads/writes when mtime has not changed.
const archiveGuard = createArchiveGuard(getSamplesMtimeMs, () => syncLedger({ ledgerDir }));
function checkIdleArchive() {
  try { archiveGuard.check(); }
  catch (error) { process.stderr.write(`[quota archive] ${error.message}\n`); }
}
checkIdleArchive();
const idleTimer = setInterval(checkIdleArchive, IDLE_CHECK_INTERVAL_MS);
idleTimer.unref();

const TOOLS = [
  {
    name: 'open_quota_panel',
    title: '拼车额度',
    description: '打开拼车额度归因面板，按账号展示当前 5 小时窗口与 7 天周限额中的本人消耗与非本人消耗。',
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
    description: '重新同步本地 agy-powertools 配额采样并返回最新个人/他人消耗归因数据。',
    inputSchema: {
      type: 'object',
      properties: {
        email: {
          type: 'string',
          description: '可选，只筛选指定 Google 账号邮箱'
        }
      }
    },
    _meta: {
      ui: {
        visibility: ['app', 'model']
      }
    }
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
    description: '拼车 5 小时窗口与周限额本人/非本人消耗归因视图',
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

function handleMessage(msg) {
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
          version: '1.4.2'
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
        const report = archiveGuard.run(() => buildQuotaReport({
          ledgerDir,
          emailFilter: typeof args.email === 'string' ? args.email : ''
        }));
        return sendResult(id, {
          content: [{ type: 'text', text: formatSummaryText(report) }],
          structuredContent: report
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
          structuredContent: report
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
      handleMessage(JSON.parse(line));
    } catch {}
  }
});
