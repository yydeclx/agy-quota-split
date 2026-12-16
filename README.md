<div align="center">

<img src="assets/logo.svg" width="64" height="64" alt="拼车额度图标" />

# Agy Quota Split · 拼车额度

**在 Antigravity 里，看清多个账号的剩余额度与消耗变化。**

[![Version](https://img.shields.io/badge/version-1.6.0-2563eb)](https://github.com/yydeclx/agy-quota-split/releases/tag/v1.6.0)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20Apple%20Silicon-64748b)
[![License: MIT](https://img.shields.io/badge/license-MIT-64748b)](LICENSE)

[安装使用](#安装使用) · [数据与归因](#数据与归因) · [隐私](#隐私) · [English](README_EN.md)

</div>

> **Antigravity 专用插件，需要先安装并启用 [Agy PowerTools](https://github.com/WhiteBr1ck/agy-powertools)。**
> 本插件从 PowerTools 生成的本地文件读取额度，不直接请求 Google 的额度服务。停用 PowerTools 后，只能查看已保存的数据，无法获得新的额度。

这是一个独立社区项目，与 Google、Antigravity 官方及 PowerTools 官方没有隶属关系。提供 [Apple 芯片 Mac 安装包](https://github.com/yydeclx/agy-quota-split/releases/download/v1.6.0/agy-quota-split-v1.6.0-macos-arm64.zip) 和 [Windows 安装包](https://github.com/yydeclx/agy-quota-split/releases/download/v1.6.0/agy-quota-split-v1.6.0.zip)。

## 界面预览

下图由真实面板代码配合**完全虚构的演示账号和数据**生成，不含真实账号、账单或会话内容。

![多账号额度看板，所有账号和数字均为演示数据](docs/images/dashboard-light.png)

<details>
<summary>查看深色模式</summary>

![深色模式，所有账号和数字均为演示数据](docs/images/dashboard-dark.png)

</details>

## 可以做什么

- **多账号总览**默认选中当前登录账号，每行 3 个，其余账号按需展开。灰色斜纹卡片表示上次采样
- **周额度与 5 小时窗口**分别展示剩余比例、重置时间和三项消耗。Gemini 与 Claude / GPT 额度池分开显示
- **本人消耗、并发他人、空窗他人**按本机请求和实际额度变化估算，支持分段明细与历史周账单
- **周额度提醒**支持自然周期到期和公开全体重置。其他电脑已激活时可手动标记，插件先显示预计倒计时，随后用实际采样校正
- **本地账本**保留最近 35 天内到期的周期及当前周期，最多展示 4 轮往期周账单。支持账号备注、月费与续费日期
- **侧边栏和右上角浮层**共用浅色与深色面板

Claude / GPT 的总览行默认折叠，可通过右上角按钮展开。展示哪些模型池取决于 PowerTools 为该账号提供的数据，不代表所有账号都有相同额度。

## 安装使用

### Mac · Apple Silicon

1. 打开一次 [Antigravity 桌面端](https://antigravity.google/download)，安装并启用 [Agy PowerTools](https://github.com/WhiteBr1ck/agy-powertools)。登录后确认 PowerTools 能读到额度，再按 **⌘Q** 完全退出 Antigravity
2. 下载并解压 [Mac ARM64 版 ZIP](https://github.com/yydeclx/agy-quota-split/releases/download/v1.6.0/agy-quota-split-v1.6.0-macos-arm64.zip)。进入 `agy-quota-split` 文件夹，双击 **Install.command**
3. 打开 Antigravity。点击右上角双环图标或在侧栏打开「拼车额度」。双击 **Check.command** 可查看最近一次有效采样时间、账本同步和浮层连接状态

安装包内置前端，无需 npm、Rosetta 或管理员权限。启动时优先使用 Antigravity 的 `agy-node`，也能使用本机 ARM64 Node.js 22.13 及以上版本。若提示未找到运行时，请先启动一次 Antigravity，或安装 [Node.js 24 LTS](https://nodejs.org/) 的 macOS ARM64 版。Intel Mac 不适用此包。

下载的是社区脚本包，未做 Apple 公证。如果双击受限，请先核对 [SHA256SUMS.txt](https://github.com/yydeclx/agy-quota-split/releases/download/v1.6.0/SHA256SUMS.txt) 并检查脚本来源。在终端输入 `/bin/sh `（末尾留空格），将解压后的 `Install.command` 拖入终端并回车。无需关闭系统安全保护。

安装器将程序放入 `~/.gemini/config/plugins/agy-quota-split`，仅合并本插件的启用设置。升级会将被替换的程序或原配置备份到 `~/.gemini/config/plugin_backups/agy-quota-split/`，其中可能含私人设置，请勿分享。账本单独保存，升级时保留。卸载时先在客户端停用插件，退出后移除该程序目录即可。

**没有图标或采样未更新**  先在 PowerTools 查看额度是否刷新。右上角浮层依赖 PowerTools 已配置的本机调试端口，沿用它的启动方式。默认读取 `~/Library/Application Support/Antigravity/DevToolsActivePort`，支持 `ANTIGRAVITY_USER_DATA_DIR`、`ANTIGRAVITY_CDP_PORT_FILE` 和 `AGY_BROWSER_ACTIVE_PORT_FILE`。只有浮层未连接时，仍可从 MCP 侧栏查看。自检显示的时间是本机最近一次有效采样时间，旧采样不能证明远端刚刚更新。

### Windows · 准备环境

1. 安装 Antigravity 桌面客户端
2. 按 [PowerTools 官方仓库](https://github.com/WhiteBr1ck/agy-powertools)的说明安装并启用它，确认它已经可以读取账号额度
3. 安装 Node.js **22.13 或更高版本**，确认终端执行 `node --version` 有输出；本项目使用 Node.js 24 验证

右上角浮层需要 Antigravity 已启用本机调试端口（启动参数 `--remote-debugging-port=0`）。请沿用 PowerTools 已配置的客户端启动方式；本插件不会修改客户端安装文件，也不会自动修改快捷方式。端口不可用时，标准 MCP 侧边栏入口仍可独立展示数据。

### Windows · 安装发布包

1. 下载 [agy-quota-split-v1.6.0.zip](https://github.com/yydeclx/agy-quota-split/releases/download/v1.6.0/agy-quota-split-v1.6.0.zip)
2. 解压，将其中的 `agy-quota-split` 文件夹放到：

   ```text
   %USERPROFILE%\.gemini\config\plugins\agy-quota-split
   ```

3. 确认 `plugin.json` 和 `dist/app.html` 直接位于该插件目录内，避免多嵌套一层文件夹
4. 重启 Antigravity，在「自定义 → 已安装」中启用「拼车额度」

发布包已经包含构建后的面板，无需安装 npm 依赖。Node.js 仍是运行 MCP 服务所必需的。升级前请退出客户端并备份旧版插件目录。替换程序文件即可，保留独立的账本目录。新版会利用本机仍然可用的历史采样重新计算归因。

若客户端没有自动列出插件，可在**退出客户端后**检查 `~/.gemini/config/config.json`，在已有 `plugins` 对象中合并以下条目，然后重新启动。**不要覆盖整个配置文件或其他插件条目。**

```json
"agy-quota-split": { "enabled": true }
```

### 从源码安装

在 Apple 芯片 Mac 上，将仓库克隆到插件目录以外的工作目录，依次执行 `npm ci`、`npm run build`、`/bin/sh Install.command`。以下命令用于 Windows 首次安装，已有插件时先备份代码并关闭客户端。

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
- **插件随 Antigravity 的 MCP 服务启动**，无需每次手动运行安装脚本
- 可见面板每分钟刷新；MCP 服务启动时归档，运行期间每 5 秒检查采样和账号时间线，输入变化后归档。关闭 Antigravity 后不承诺后台持续采集
- “刷新”是重新读取本地数据，不会强制 PowerTools 立即查询远端额度

## 数据与归因

### 三项消耗怎么看

| 面板项目 | 计算依据 |
| --- | --- |
| 本人消耗 | 对得上本机请求、模型、Token 数和额度扣减的部分 |
| 并发他人 | 本机有使用的采样区间内，扣除本机估计用量、延迟扣费和回补后，多出来的消耗 |
| 空窗他人 | 本机没有观测到请求的采样区间里，排除已匹配的延迟扣费后剩下的消耗 |

**三项都是估算。** 插件只能识别本机可见的请求。同一人换电脑使用也可能落入他人消耗。采样间隔内无法确认两个人是否在同一秒发起请求。周额度和 5 小时窗口各有自己的分母，不能相加。

蓝色、深橙色、橙色对应上述三项，进度条空白表示剩余。只有快照、缺少计数、计数回退或记录冲突时，无法判断的部分留在灰色斜纹中，缺少依据的数值显示为 “—”。三项之和此时可能小于总消耗。查看历史数据时，请先确认采样时间。

### 如何校准

1. 按账号和模型池去重请求，用模型的输入、缓存读取、输出分别计价。输出已含推理 Token，避免重复计算
2. 用 [ModelDial 的 Antigravity 实测](https://modeldial.com/subscriptions/antigravity)和 [Wokey 的时间记录](https://wokey.ai/antigravity-limits)校验共享额度权重。月度满额数据仅用作折算参考，同一池内各模型的 Token 上限不可相加
3. 结合本机反复出现的成本与扣减比例，分别校准每个账号的额度池，并用同期读数估算周额度与 5 小时窗口的换算比例。新采样到达后自动重算，优先使用稳定的本机记录
4. 按请求完成时间匹配预扣、延迟扣费和退款。换算比例稳定后，用 5 小时记录核对跨采样段的周扣费，保留有证据支持的并发和空窗消耗。跨长时段调整时，需同时找到本机请求记录和可分配的周扣费差额。5 小时用量不会叠加到周用量里

下表为当前版本使用的 [Gemini API 标准价格](https://ai.google.dev/gemini-api/docs/pricing)和 2026-12-12 的公开实测参考。前三个价格列单位均为美元／百万 Token，最后一列是对 API 等值成本的额外权重。

| 模型 | 输入 | 缓存读取 | 输出 | 额度权重 |
| --- | ---: | ---: | ---: | ---: |
| Neon | 3 | 0.15 | 15 | 1× |
| Carbon | 4 | 0.20 | 20 | 3× |
| Hydrogen | 1.5 | 0.075 | 7.5 | 1× |

同样的 Token 组合下，Carbon 约消耗 Neon 的 4 倍，Hydrogen 约为一半。旧记录按请求时间区分 2026-12-01 前后的 Carbon 权重，切换时点为近似值。其他模型使用内置费率或 PowerTools 可用价格，缺少可靠价格的请求不按免费处理。各档容量、峰时策略和缓存比例都会影响实际可用 Token 数。公开参考值随版本发布，插件不会向这些定价站点上传或查询个人记录。

### 本地数据与提醒

顶部的「公开重置监测」每分钟查询一次 [AGY Resets](https://agyresets.com/) 的公开公告接口。新公告、预告或观察信号会提醒一次。若连接失败，显示上次缓存并延长重试间隔。公告时间代表公开消息的发布时间，个人额度是否到账仍以本机数据为准。观察信号来自第三方规则判断，卡片会显示其来源。环境变量 `QUOTA_SPLIT_RESET_MONITOR=0` 可关闭该功能。

| 本地来源 | 用途 |
| --- | --- |
| PowerTools `accounts.json` | 最新额度快照，包含满额 100% 但尚无重置时间的模型池 |
| PowerTools `quota-samples.json` | 历史额度变化与本机请求计数 |
| PowerTools `account-timeline.json` | 账号切换记录 |
| PowerTools `db-events-cache.json`、`usage-history-cache.json` | 本机请求去重、时间和模型 Token 构成，按配置纳入本机 CLI 的记录 |
| PowerTools `settings.json`、`pricing.json` | 采样范围与可用的模型费率 |
| 本插件 `ledger.json` | 独立归档、备注、月费与续费日期 |

PowerTools 默认数据目录为 `~/.gemini/antigravity/plugin_data/agy-powertools/`；本插件账本位于 `~/.gemini/antigravity/plugin_data/agy-quota-split/`。本插件只读前者，写入自己的账本。

## 隐私

- 个人额度与备注在本机处理。公开重置查询只发出匿名 GET 请求，不传送邮箱、余额或账本
- 从 `accounts.json` 仅提取邮箱、套餐类别、额度、时间及当前账号标识等白名单字段，不把凭据字段复制到报告或账本。请求明细仅在本地聚合，不把原始事件或对话写入账本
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
npm run demo
```

`npm test` 先构建面板，再用临时目录和合成数据验证归因、账本、连接、安装升级与后台归档。运行 `python3 scripts/package-release.py` 可生成两份 ZIP 及校验文件。维护者可手动运行 [Apple Silicon 验证](https://github.com/yydeclx/agy-quota-split/actions/workflows/apple-silicon.yml)，用 ARM64 运行器解压安装、调用 Antigravity 的内置运行时，并在隔离的 Chrome 模拟工具栏里检查浮层。此测试不登录个人账号。

`npm run demo` 生成 `.preview/` 下的演示页面，只使用仓库中的合成数据。需要手动检查真实客户端时，`npm run sync` 会更新已打开的本插件面板；它不会替代服务端重启。

## 致谢与许可

感谢 [Agy PowerTools](https://github.com/WhiteBr1ck/agy-powertools) 提供本地额度数据与界面交互参考。本项目不捆绑 PowerTools，需单独安装。MCP Apps SDK 等第三方组件的许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

本项目采用 [MIT License](LICENSE)。
