# Agy Quota Split

**A local multi-account quota dashboard built exclusively for Antigravity.**

> **Requires [Agy PowerTools](https://github.com/WhiteBr1ck/agy-powertools), installed and enabled.** This plugin reads PowerTools' local snapshots and samples. It does not query Google's quota service directly. Without PowerTools, saved data remains historical and cannot refresh.

[简体中文](README.md) · [Releases](https://github.com/yydeclx/agy-quota-split/releases)

![Dashboard rendered with entirely synthetic accounts and values](docs/images/dashboard-light.png)

All screenshots use fictional accounts and synthetic data, rendered with the actual panel code. No real account names, emails, conversations or billing records are included.

## Features

- Weekly and five-hour quota windows, Gemini and shared Claude/GPT pools when provided by the source
- Three accounts per row with independent controls for extra accounts and Claude/GPT
- Default selection follows the current account. Stale readings have a striped background
- Three usage estimates, segment details, weekly summaries and account notes
- Weekly activation reminders with manual confirmation for use on another device
- A shared panel for the Antigravity sidebar and top-right overlay, with light/dark themes

## Requirements and installation

This independent community project supports Windows and Apple Silicon Macs. Both releases contain the built panel and require Antigravity desktop and Agy PowerTools.

### Apple Silicon Mac

1. Start [Antigravity](https://antigravity.google/download) once, enable [Agy PowerTools](https://github.com/WhiteBr1ck/agy-powertools), sign in and confirm quota readings. Quit Antigravity with **⌘Q**.
2. Extract the [macOS ARM64 release](https://github.com/yydeclx/agy-quota-split/releases/download/v1.6.0/agy-quota-split-v1.6.0-macos-arm64.zip) and open **Install.command**.
3. Relaunch Antigravity and open the sidebar or top-right icon. Run **Check.command** to see the last valid sample time, archive status and overlay connection.

The launcher prefers Antigravity's own `agy-node` and supports a local ARM64 Node.js 22.13+ fallback. No npm installation, administrator privileges or Rosetta required. Intel Macs are outside the scope of this package. The community scripts are not Apple-notarized. If Finder blocks the script, verify the [checksums](https://github.com/yydeclx/agy-quota-split/releases/download/v1.6.0/SHA256SUMS.txt), review the files, and run `/bin/sh` followed by a space and the path to `Install.command` in Terminal.

The installer enables the plugin in `~/.gemini/config/config.json` and installs it in `~/.gemini/config/plugins/agy-quota-split`. Replaced files are backed up in `~/.gemini/config/plugin_backups/agy-quota-split/`. Keep these backups private. For a source build, clone outside the plugin directory and run `npm ci`, `npm run build` and `/bin/sh Install.command`.

### Windows

1. Install Antigravity and PowerTools; confirm PowerTools can read account quotas
2. Install Node.js and verify `node --version`
3. Download [agy-quota-split-v1.6.0.zip](https://github.com/yydeclx/agy-quota-split/releases/download/v1.6.0/agy-quota-split-v1.6.0.zip)
4. Extract the `agy-quota-split` folder into `%USERPROFILE%\.gemini\config\plugins\`
5. Restart Antigravity and enable **拼车额度** under the installed plugins page

The release includes `dist/app.html` and runs without installing npm dependencies. To upgrade, quit the client, back up the previous plugin folder and replace the program files. Keep the separate ledger directory. Historical estimates can change when recalculated with the new weights.

The top-right overlay needs the client's local debugging port (`--remote-debugging-port=0`). Keep the launch method configured for PowerTools. The plugin does not patch the application or shortcuts. The standard MCP sidebar does not require this overlay connection.

If the plugin is not listed, exit the client and merge `"agy-quota-split": { "enabled": true }` into the existing `plugins` object in `~/.gemini/config/config.json`. Do not replace other settings.

For source installation, clone this repository into the plugin directory and run `npm ci` and `npm run build`. Antigravity starts the MCP service. It checks local inputs for changes every five seconds without running a synchronous hook on each turn.

## Attribution and privacy

The weekly and five-hour panels each show three estimates. Each percentage uses its own window's full quota as the denominator.

| Label | What it means |
| --- | --- |
| 本人消耗 · Local | Deductions matched to this device's model usage |
| 并发他人 · Concurrent | Residual usage in intervals with local activity, after matching delayed charges and credits |
| 空窗他人 · Idle | Deductions in intervals without observed local activity, after matching delayed charges |

**The plugin cannot identify individual users.** Your activity on a different device can appear in either of the last two categories. Two requests in one interval may not overlap in real time. Missing or inconsistent data stays in the striped part of the bar. A dash means the value is unavailable. The empty part shows remaining quota.

The plugin prices uncached input, cache reads and output separately using [Gemini API prices](https://ai.google.dev/gemini-api/docs/pricing) and checks the conversion against [ModelDial's Antigravity measurements](https://modeldial.com/subscriptions/antigravity) and [Wokey's observations](https://wokey.ai/antigravity-limits). For the same token mix, the December 2026 estimate is 4× Neon for Carbon and 0.5× for Hydrogen. The historical Carbon transition time is approximate. The models share a pool, so single-model token ceilings cannot be added together. Stable local observations take precedence over the published estimates. The plugin recalibrates by account and pool as readings arrive.

The plugin matches reservations and delayed charges to request completion times. Once the conversion between windows is stable, 5-hour readings help separate concurrent and idle usage within a weekly checkpoint. Matching across longer gaps requires evidence of both local usage and a surplus weekly charge. The plugin never adds 5-hour usage to the weekly total.

The public reset card polls [AGY Resets](https://agyresets.com/) once a minute and shows a dismissible alert for new announcements, scheduled resets or watch signals. The card keeps its last successful result if the source is offline. It shows public announcement times. Check your local balance for account-level confirmation. Set `QUOTA_SPLIT_RESET_MONITOR=0` to disable this feature.

PowerTools' `accounts.json`, `quota-samples.json` and `account-timeline.json` supply quota and activity data. Local request records from `db-events-cache.json` and `usage-history-cache.json` are deduplicated in memory, including local CLI records when enabled. The plugin reads `settings.json` and `pricing.json` for source settings and additional prices. It writes its own ledger to `~/.gemini/antigravity/plugin_data/agy-quota-split/` and leaves PowerTools files untouched. Refresh reads local files. Pricing sources are offline references.

The public reset request is anonymous and carries no account or quota details. Only allowlisted account and quota fields are extracted from the local source account file. Never attach complete account files, credentials or personal ledgers to an Issue.

The overlay uses local CDP and host DOM integration; client updates may require adaptation. Do not expose the debugging port beyond the local computer.

## Development

```sh
npm ci
npm test
npm run demo
python3 scripts/package-release.py
```

The automated tests use temporary fixtures and mocked connections. Real-client UI checks are separate. `npm run demo` generates synthetic preview pages in `.preview/`. To uninstall, disable the plugin, exit the client and remove the plugin folder; the separate ledger remains unless you explicitly remove it.

## Credits and license

Quota data and interaction inspiration: [Agy PowerTools](https://github.com/WhiteBr1ck/agy-powertools), installed separately. This project is MIT licensed; see [LICENSE](LICENSE) and [third-party notices](THIRD_PARTY_NOTICES.md).
