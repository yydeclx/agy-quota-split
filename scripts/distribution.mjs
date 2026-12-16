import { chmodSync, copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export const name = 'agy-quota-split';
const runtime = [
  'archive-guard', 'attribution-calibration', 'engine', 'engine-cli', 'ledger-storage',
  'native-cdp', 'native-host', 'native-platform', 'native-ui', 'quota-breakdown',
  'quota-snapshots', 'reset-monitor', 'server', 'sync-hook', 'token-cost', 'weekly-activation',
];
const common = [
  'plugin.json', 'hooks.json', 'mcp_config.json', 'assets/logo.svg', 'assets/logo-toolbar.svg',
  'skills/quota-split/SKILL.md', 'dist/app.html', 'LICENSE', 'THIRD_PARTY_NOTICES.md',
  'README.md', 'README_EN.md', 'CHANGELOG.md', 'docs/images/dashboard-dark.png', 'docs/images/dashboard-light.png',
  ...runtime.map(module => 'src/' + module + '.mjs'),
];
const mac = ['Install.command', 'Check.command', 'scripts/macos-node.sh', 'scripts/install-macos.mjs', 'scripts/distribution.mjs'];

export function isMacInstall(root, server) {
  const expected = macConfig().mcpServers['quota-split'];
  return server?.command === expected.command && isDeepStrictEqual(server.args, expected.args) &&
    [...common, ...mac].filter(file => !file.startsWith('docs/') && !file.endsWith('.md')).every(file => {
      const stat = lstatSync(join(root, file), { throwIfNoEntry:false });
      return stat?.isFile() && stat.size > 0;
    });
}

export function macConfig(nodePath) {
  const server = {
    command: '/bin/sh',
    args: ['${PLUGIN_ROOT}/scripts/macos-node.sh', '${PLUGIN_ROOT}/src/server.mjs', '--data-dir', '${PLUGIN_DATA}'],
  };
  if (nodePath) server.env = { QUOTA_SPLIT_NODE_BIN: nodePath };
  return { mcpServers: { 'quota-split': server } };
}

// The same allowlist serves both the release archive and a local source install.
// Never copy a checkout, user data, native build dependencies or arbitrary scripts.
export function copyDistribution(source, target, { macOS = false, nodePath } = {}) {
  const licenses = readdirSync(join(source, 'licenses')).filter(f => /^[a-z0-9.-]+-license(?:\.md)?$/i.test(f));
  if (!licenses.length) throw new Error('缺少依赖许可文件，请重新下载完整发布包');
  const files = [...common, ...licenses.map(f => 'licenses/' + f), ...(macOS ? mac : [])];
  for (const file of files) {
    const from = join(source, file);
    const to = join(target, file);
    if (!lstatSync(from).isFile()) throw new Error('安装文件格式无效 ' + file);
    mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
    if (macOS && file === 'mcp_config.json') {
      writeFileSync(to, JSON.stringify(macConfig(nodePath), null, 2) + '\n');
    } else if (file.endsWith('.command') || file.endsWith('.sh')) {
      writeFileSync(to, readFileSync(from, 'utf8').replaceAll('\r\n', '\n'));
      chmodSync(to, 0o755);
    } else {
      copyFileSync(from, to);
    }
  }
  const manifest = JSON.parse(readFileSync(join(target, 'plugin.json'), 'utf8'));
  if (manifest.name !== name || !/^\d+\.\d+\.\d+$/.test(manifest.version)) throw new Error('插件清单无效');
  if (!readFileSync(join(target, 'dist/app.html'), 'utf8').includes('name="quota-panel-revision"')) {
    throw new Error('面板构建不完整，请下载发布包或先执行 npm run build');
  }
  return manifest;
}
