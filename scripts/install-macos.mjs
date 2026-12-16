import {
  constants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getArchiveStamp } from '../src/engine.mjs';
import { readJson, readLedger, withLedgerLock } from '../src/ledger-storage.mjs';
import { copyDistribution, isMacInstall, name } from './distribution.mjs';

const script = fileURLToPath(import.meta.url);
const sourceRoot = resolve(dirname(script), '..');
const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v);
const privateDir = { recursive: true, mode: 0o700 };

function paths(home) {
  const config = join(home, '.gemini', 'config');
  const plugins = join(config, 'plugins');
  const data = join(home, '.gemini', 'antigravity', 'plugin_data');
  return {
    config, plugins, settings: join(config, 'config.json'), target: join(plugins, name),
    lock: join(config, '.' + name + '-install'), backups: join(config, 'plugin_backups', name),
    data: join(data, name), samples: join(data, 'agy-powertools'),
  };
}

function assertLocal(home, ...paths) {
  for (const path of paths) {
    let current = home;
    const parts = relative(home, path).split(sep);
    for (const part of parts) {
      current = join(current, part);
      if (!part || part === '..' || lstatSync(current, { throwIfNoEntry:false })?.isSymbolicLink()) {
        throw new Error('安装路径包含目录链接或越界，请检查 ~/.gemini/config');
      }
    }
  }
}

function settings(file) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return { raw: null, config: {} };
  if (!stat.isFile()) throw new Error('config.json 不是普通文件，已停止安装');
  const raw = readFileSync(file, 'utf8');
  let config;
  try {
    config = JSON.parse(raw.replace(/^\uFEFF/, ''), (_, value, context) =>
      typeof value === 'number' ? JSON.rawJSON(context.source) : value);
  } catch {}
  const record = value => isObject(value) && !JSON.isRawJSON(value);
  if (!record(config) || (config.plugins !== undefined && !record(config.plugins)) ||
      (config.plugins?.[name] !== undefined && !record(config.plugins[name]))) {
    throw new Error('无法安全读取 Antigravity 的 config.json，原配置已保留');
  }
  return { raw, config };
}

// Claim the actual file, then check it again. A writer may have replaced it
// after the last read. linkSync publishes a fully flushed file only if the
// destination is still absent, unlike renameSync which overwrites a new writer.
function enablePlugin(file, raw, staged, backupDir) {
  const previous = raw === null ? null : join(backupDir, 'config.json');
  if (previous) renameSync(file, previous);
  try {
    if (previous && settings(previous).raw !== raw) throw new Error('安装过程中配置已变更，请重试');
    linkSync(staged, file);
  } catch (error) {
    if (previous) {
      try { copyFileSync(previous, file, constants.COPYFILE_EXCL); }
      catch (restore) {
        if (restore.code !== 'EEXIST') throw new Error('无法恢复配置，原文件保存在 ' + previous, {cause:restore});
      }
    }
    if (error.code === 'EEXIST') throw new Error('安装过程中配置已变更，已保留新配置，请重试');
    throw error;
  }
}

// Keep backups and staging outside plugins/ so Antigravity never loads two copies.
export function installMac({ home = homedir(), source = sourceRoot, nodePath = process.execPath } = {}) {
  home = realpathSync(home);
  const p = paths(home);
  const validatePaths = () => assertLocal(home, p.target, p.settings, p.backups, p.lock + '.locks');
  validatePaths();
  mkdirSync(p.config, privateDir);
  return withLedgerLock(p.lock, () => {
    validatePaths();
    const { raw, config } = settings(p.settings);
    const existing = lstatSync(p.target, { throwIfNoEntry: false });
    if (existing && (!existing.isDirectory() || readJson(join(p.target, 'plugin.json'), null)?.name !== name)) {
      throw new Error('目标目录不是有效的同名插件，已保留原文件');
    }
    const temp = mkdtempSync(join(p.config, '.' + name + '-stage-'));
    const staged = join(temp, name);
    const update = config.plugins?.[name]?.enabled !== true;
    const stagedSettings = join(temp, 'config.json');
    let backup, backupDir;
    try {
      const manifest = copyDistribution(source, staged, { macOS: true, nodePath });
      if (update) {
        config.plugins ??= {};
        config.plugins[name] = { ...config.plugins[name], enabled: true };
        writeFileSync(stagedSettings, JSON.stringify(config, null, 2) + '\n', {flag:'wx',mode:0o600,flush:true});
      }
      validatePaths();
      mkdirSync(p.plugins, privateDir);
      if (existing || (raw !== null && update)) {
        mkdirSync(p.backups, privateDir);
        backupDir = mkdtempSync(join(p.backups, 'previous-'));
      }
      if (existing) {
        backup = join(backupDir, name);
        validatePaths();
        renameSync(p.target, backup);
      }
      let swapped = false;
      try {
        renameSync(staged, p.target);
        swapped = true;
        validatePaths();
        if (settings(p.settings).raw !== raw) throw new Error('安装过程中配置已变更，请退出 Antigravity 后重试');
        if (update) enablePlugin(p.settings, raw, stagedSettings, backupDir);
      } catch (error) {
        if (swapped) renameSync(p.target, staged);
        if (backup) renameSync(backup, p.target);
        throw error;
      }
      return { version: manifest.version, backup, backupDir };
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
}

function alive(pid, root) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); } catch { return false; }
  if (process.platform !== 'darwin') return true;
  // A PID alone may have been reused after a reboot.
  const processInfo = spawnSync('/bin/ps',['-ww','-p',String(pid),'-o','command='],{encoding:'utf8',timeout:2000});
  return processInfo.status === 0 && processInfo.stdout.includes(join(root, 'src/server.mjs'));
}

// Read only. Do not start a second monitor or echo account identifiers, tokens or settings.
export function checkMac(home = homedir()) {
  const p = paths(home);
  const { config } = settings(p.settings);
  const plugin = readJson(join(p.target, 'plugin.json'), null);
  const server = readJson(join(p.target, 'mcp_config.json'), null)?.mcpServers?.['quota-split'];
  const installed = plugin?.name === name && config.plugins?.[name]?.enabled === true && isMacInstall(p.target, server);
  const pt = join(p.plugins, 'agy-powertools');
  const dependency = readJson(join(pt, 'plugin.json'), null)?.name === 'agy-powertools' &&
    config.plugins?.['agy-powertools']?.enabled !== false && existsSync(join(pt, 'sidecars/inspector/main.mjs')) &&
    existsSync(join(pt, 'sidecars/inspector/sidecar.json'));
  const samples = readJson(join(p.samples, 'quota-samples.json'), [], Array.isArray);
  let lastSample = 0;
  for (const entry of samples) {
    if (!Number.isFinite(entry?.resetTimeMs) || !Array.isArray(entry.checkpoints)) continue;
    for (const point of entry.checkpoints) {
      if (Number.isFinite(point?.atMs) && Number.isFinite(point.fraction) &&
          point.fraction >= 0 && point.fraction <= 1) lastSample = Math.max(lastSample, point.atMs);
    }
  }
  const ledger = readLedger(join(p.data, 'ledger.json'));
  const archived = lastSample > 0 && ledger.archiveStamp === getArchiveStamp(p.samples) &&
    Object.values(ledger.cycles).some(c => c.fractionAtMs === lastSample && c.points.length > 0);
  const status = readJson(join(p.data, 'native-status.json'), null);
  const running = !!installed && status?.version === plugin.version &&
    ['waiting','connected'].includes(status.state) && alive(status.pid, p.target);
  return {
    version: plugin?.version, installed, dependency, lastSample, archived, running,
    connected: running && status.state === 'connected' && status.connections > 0,
  };
}

function main(args) {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('请在 Apple 芯片 Mac 上运行');
  if (args.length && (args.length !== 1 || args[0] !== '--check')) throw new Error('仅支持安装或 --check');
  const install = !args.length;
  console.log('拼车额度 · Apple Silicon · Node.js ' + process.versions.node + ' arm64');
  if (install) {
    // The desktop may save its own copy of config.json on shutdown.
    // agy-node can itself be named Antigravity, so exclude this process.
    const desktop = spawnSync('/usr/bin/pgrep', ['-x','-U',String(process.getuid()),'Antigravity'],
      { encoding:'utf8', timeout:2000 });
    if (![0,1].includes(desktop.status)) throw new Error('无法确认 Antigravity 是否已退出，请稍后重试。');
    if (desktop.status === 0 && desktop.stdout.trim().split(/\s+/).some(pid => Number(pid) !== process.pid)) {
      throw new Error('请先保存工作并按 ⌘Q 完全退出 Antigravity，再运行 Install.command。');
    }
    const result = installMac({ nodePath: process.env.QUOTA_SPLIT_NODE_BIN || process.execPath });
    console.log('已安装并启用 v' + result.version + '。请打开 Antigravity。');
    if (result.backupDir) console.log('本次替换的文件已备份到 ' + result.backupDir);
  }
  let check;
  try { check = checkMac(); } catch (error) {
    console.error('自检暂未完成，数据未改动。请稍后再运行 Check.command。' + error.message);
    process.exitCode = 2;
    return;
  }
  if (!check.installed) console.log('插件未安装或未启用，请运行 Install.command。');
  else if (!install) console.log('插件已启用 v' + check.version);
  if (!check.dependency) console.log('请先安装并启用 Agy PowerTools，再打开 Antigravity。https://github.com/WhiteBr1ck/agy-powertools');
  if (!check.lastSample) console.log('尚无有效采样，请在 Antigravity 中登录并用 PowerTools 刷新额度。');
  else console.log('PowerTools 最近采样 ' + new Date(check.lastSample).toLocaleString() +
    (check.archived ? '，已归档。' : '，等待归档。'));
  if (install) {
    console.log('重启后查看右上角拼车额度，也可运行 Check.command 检查监测状态。');
    return;
  }
  if (!check.running) console.log('未检测到运行中的浮层进程，请检查 Antigravity 中插件的 MCP 状态。');
  else if (!check.connected) console.log('监测进程已启动，浮层等待连接。请检查 PowerTools 的桌面集成。');
  else console.log('监测进程运行中，右上角浮层已连接。');
  if (!check.installed || !check.dependency || !check.archived || !check.connected) process.exitCode = 2;
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === script) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error('拼车额度 · ' + error.message); process.exitCode = 1; }
}
