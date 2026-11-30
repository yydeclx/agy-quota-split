<div align="center">

<img src="assets/logo.svg" width="64" height="64" alt="拼车额度图标" />

# Agy Quota Split · 拼车额度

**在 Antigravity 里，看清多个账号的剩余额度与消耗变化。**

[![Version](https://img.shields.io/badge/version-1.4.2-2563eb)](https://github.com/yydeclx/agy-quota-split/releases)
![Platform](https://img.shields.io/badge/platform-Windows-64748b)
[![License: MIT](https://img.shields.io/badge/license-MIT-64748b)](LICENSE)

[安装使用](#安装使用) · [数据与归因](#数据与归因) · [隐私](#隐私) · [English](README_EN.md)

</div>

> **Antigravity 专用插件，需要先安装并启用 [Agy PowerTools](https://github.com/WhiteBr1ck/agy-powertools)。**
> 本插件从 PowerTools 生成的本地文件读取额度，不直接请求 Google 的额度服务。停用 PowerTools 后，只能查看已保存的数据，无法获得新的额度。

这是一个社区项目，与 Google、Antigravity 官方及 PowerTools 官方没有隶属关系。当前验证环境为 **Windows + Antigravity 2.0 桌面端 + PowerTools 2.19.1 + Node.js 24**；其他平台未验证。

## 界面预览

下图由真实面板代码配合**完全虚构的演示账号和数据**生成，不含真实账号、账单或会话内容。

![多账号额度看板，所有账号和数字均为演示数据](docs/images/dashboard-light.png)

<details>
<summary>查看深色模式</summary>

![深色模式，所有账号和数字均为演示数据](docs/images/dashboard-dark.png)

</details>

## 可以做什么

- **多账号总览**：默认展示一行 3 个账号，其余账号按需展开；打开面板优先选中当前登录账号
- **周额度与 5 小时窗口**：查看 Gemini、Claude / GPT 共享额度池的剩余比例和重置时间；未提供的额度或时间保持未知
- **消耗归因参考**：结合本机请求计数和额度变化，展示本人活动、空窗消耗与未归因部分；异常并发仅做估算提示
- **独立账本**：自动归档采样，保留最近 35 天明细及最多 4 轮历史周账单；支持账号备注、月费与续费日期
- **两个入口，同一界面**：侧边栏面板与右上角双环图标浮层共用前端；浅色/深色主题、轻量动画、细滚动条

Claude / GPT 的总览行默认折叠，可通过右上角按钮展开。展示哪些模型池取决于 PowerTools 为该账号提供的数据，不代表所有账号都有相同额度。

## 安装使用

### 1. 准备环境

1. 安装 Antigravity 桌面客户端
2. 按 [PowerTools 官方仓库](https://github.com/WhiteBr1ck/agy-powertools)的说明安装并启用它，确认它已经可以读取账号额度
3. 安装 Node.js **22.13 或更高版本**，确认终端执行 `node --version` 有输出；本项目使用 Node.js 24 验证

右上角浮层需要 Antigravity 已启用本机调试端口（启动参数 `--remote-debugging-port=0`）。请沿用 PowerTools 已配置的客户端启动方式；本插件不会修改客户端安装文件，也不会自动修改快捷方式。端口不可用时，标准 MCP 侧边栏入口仍可独立展示数据。

### 2. 安装发布包（推荐）

1. 在 [Releases](https://github.com/yydeclx/agy-quota-split/releases) 下载 `agy-quota-split-v1.4.2.zip`
2. 解压，将其中的 `agy-quota-split` 文件夹放到：

   ```text
   %USERPROFILE%\.gemini\config\plugins\agy-quota-split
   ```

3. 确认 `plugin.json` 和 `dist/app.html` 直接位于该插件目录内，避免多嵌套一层文件夹
4. 重启 Antigravity，在「自定义 → 已安装」中启用「拼车额度」

发布包已经包含构建后的面板；无需安装 npm 依赖。Node.js 仍是运行 MCP 服务所必需的。

若客户端没有自动列出插件，可在**退出客户端后**检查 `~/.gemini/config/config.json`，在已有 `plugins` 对象中合并以下条目，然后重新启动。**不要覆盖整个配置文件或其他插件条目。**

```json
"agy-quota-split": { "enabled": true }
```

### 从源码安装

以下命令用于首次安装；目标目录已经存在时不要覆盖，请先备份代码并关闭客户端。

```powershell
$pluginDir = Join-Path $HOME '.gemini/config/plugins/agy-quota-split'
git clone https://github.com/yydeclx/agy-quota-split.git $pluginDir
Set-Location $pluginDir
npm ci
npm run build
```

随后按上面的步骤启用插件。仓库不提交 `dist/`，从源码安装必须构建。

### 日常使用与启动

- 点击侧边栏「插件 → 拼车额度」，或右上角的双环图标打开面板
- 插件启用后由 Antigravity 的 MCP 服务启动；无需每次手动运行脚本。**随 Antigravity 启动，不是独立的 Windows 开机服务**
- 可见面板每分钟刷新；MCP 服务运行期间每 5 分钟检查采样文件是否变化，对话结束钩子也会触发归档。关闭 Antigravity 后不承诺后台持续采集
- “刷新”是重新读取本地数据，不会强制 PowerTools 立即查询远端额度

## 数据与归因

| 本地来源 | 用途 |
| --- | --- |
| PowerTools `accounts.json` | 最新额度快照，包含满额 100% 但尚无重置时间的模型池 |
| PowerTools `quota-samples.json` | 历史额度变化与本机请求计数 |
| PowerTools `account-timeline.json` | 账号切换记录 |
| 本插件 `ledger.json` | 独立归档、备注、月费与续费日期 |

PowerTools 默认数据目录为 `~/.gemini/antigravity/plugin_data/agy-powertools/`；本插件账本位于 `~/.gemini/antigravity/plugin_data/agy-quota-split/`。本插件只读前者，写入自己的账本。

**归因不是精确计费，也不能在多人同时使用时准确分账。** “本人归因”表示有本机请求活动的采样区间；其他人可能同时消耗额度。“他人消耗”来自空窗判断或异常并发估算，也可能受采样延迟、其他设备活动影响。计数缺失、回退或不能解释的差额显示为未归因，不当成零消耗。

进度条的**填色代表已用，空白代表剩余**：蓝色为本人归因，橙色为他人归因，灰色斜纹为未归因。时间参考线按周期进度线性计算，不是服务方给出的可用额度预测。过旧的数据标为“上次采样”；缺失重置时间不生成虚构倒计时。

## 隐私

- 额度与备注在本机处理；本插件没有遥测、远端上传或账号登录功能
- 从 `accounts.json` 仅提取邮箱、额度、时间及当前账号标识等白名单字段，不把来源文件中的凭据字段复制到报告或账本
- UI 挂载使用本机回环 CDP；右上角浮层依赖宿主 DOM，客户端更新后可能需要适配
- 仓库和发布包不包含个人账本、账号文件、日志、备份、用户配置或运行时缓存
- 提交 Issue 前请隐藏邮箱、账号别名、令牌和账本内容，不要上传完整的 PowerTools `accounts.json`

## 常见问题

**没有 PowerTools 能用吗？** 不能获取新的额度。已有账本或残留采样可供历史查看，但不会自动更新。

**新账号的 Claude / GPT 没有倒计时？** 满额时来源可能尚未提供重置时间。显示 100% 和“重置时间尚未提供”是正常情况；未提供某个模型池时不会虚构额度。

**右上角没有图标？** 确认插件已启用、Node.js 可用、PowerTools 启动方式保留了本机调试端口。可查看本插件数据目录中的 `native-status.json`；`connected` 只表示桥接已连接，最终仍需实际打开面板确认。不要把调试端口暴露到局域网或公网。

**能直接精确区分车友和本人吗？** 不能。当前结果是基于有限采样的归因参考，尤其不适合用于多人同时使用时的精确收费或争议判定。

**如何卸载？** 先在 Antigravity 中停用插件并退出客户端，再删除插件目录。账本目录独立保留；是否删除历史数据由你决定。

## 开发与验证

```powershell
npm ci
npm test
npm run build
npm run demo
```

`npm test` 使用临时目录和模拟连接，覆盖额度守恒、快照新旧顺序、异常计数、账本锁与原子写入、桥接错误清理等 123 项测试，不访问真实账号。实际 Antigravity 界面交互另行验收，不包含在这 123 项中。

`npm run demo` 生成 `.preview/` 下的演示页面，只使用仓库中的合成数据。需要手动检查真实客户端时，`npm run sync` 会更新已打开的本插件面板；它不会替代服务端重启。

## 致谢与许可

感谢 [Agy PowerTools](https://github.com/WhiteBr1ck/agy-powertools) 提供本地额度数据与界面交互参考。本项目不捆绑 PowerTools，需单独安装。MCP Apps SDK 等第三方组件的许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

本项目采用 [MIT License](LICENSE)。
