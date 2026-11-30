# Agy Quota Split

**A local multi-account quota dashboard built exclusively for Antigravity.**

> **Requires [Agy PowerTools](https://github.com/WhiteBr1ck/agy-powertools), installed and enabled.** This plugin reads PowerTools' local snapshots and samples. It does not query Google's quota service directly. Without PowerTools, saved data remains historical and cannot refresh.

[简体中文](README.md) · [Releases](https://github.com/yydeclx/agy-quota-split/releases)

![Dashboard rendered with entirely synthetic accounts and values](docs/images/dashboard-light.png)

All screenshots use fictional accounts and synthetic data, rendered with the actual panel code. No real account names, emails, conversations or billing records are included.

## Features

- Weekly and five-hour quota windows, Gemini and shared Claude/GPT pools when provided by the source
- Three accounts per overview row; additional accounts and Claude/GPT rows can be expanded independently
- Default selection follows the current account; account notes, monthly fees and renewal dates
- Local usage attribution, unknown-usage segments, and historical weekly summaries
- A shared panel for the Antigravity sidebar and top-right overlay, with light/dark themes

## Requirements and installation

Tested on Windows, Antigravity 2.0 desktop, PowerTools 2.19.1 and Node.js 24. Node.js 22.13+ is required. Other platforms are not verified. This is a community project, not an official Google, Antigravity or PowerTools product.

1. Install Antigravity and PowerTools; confirm PowerTools can read account quotas
2. Install Node.js and verify `node --version`
3. Download `agy-quota-split-v1.4.2.zip` from Releases
4. Extract the `agy-quota-split` folder into `%USERPROFILE%\.gemini\config\plugins\`
5. Restart Antigravity and enable **拼车额度** under the installed plugins page

The release includes `dist/app.html`; npm dependencies are not needed to run that package. The top-right overlay needs the client's local debugging port (`--remote-debugging-port=0`). Keep the launch method configured for PowerTools. The plugin does not patch the application or shortcuts. The standard MCP sidebar does not require this overlay connection.

If the plugin is not listed, exit the client and merge `"agy-quota-split": { "enabled": true }` into the existing `plugins` object in `~/.gemini/config/config.json`. Do not replace other settings.

For source installation, clone this repository into the plugin directory and run `npm ci` and `npm run build`. The plugin starts through Antigravity's MCP service; it is **not** an independent Windows startup service.

## Attribution and privacy

PowerTools' `accounts.json`, `quota-samples.json` and `account-timeline.json` supply quota and activity data. This plugin writes its own ledger to `~/.gemini/antigravity/plugin_data/agy-quota-split/` and does not modify PowerTools data. Refresh reads local files; it does not force a remote refresh.

**Attribution is an estimate, not exact per-user billing.** Concurrent users, other devices and sampling delays can affect the split. Missing or inconsistent counters remain unknown. Filled bar segments represent **used** quota; the empty portion represents remaining quota. Missing reset timestamps are not invented.

There is no telemetry or upload feature. Only allowlisted account and quota fields are extracted from the source account file; credential fields are not copied into reports or the ledger. Never attach complete account files, credentials or personal ledgers to an Issue.

The overlay uses local CDP and host DOM integration; client updates may require adaptation. Do not expose the debugging port beyond the local computer.

## Development

```sh
npm ci
npm test
npm run build
npm run demo
```

The 123 automated tests use temporary fixtures and mocked connections. Real-client UI checks are separate. `npm run demo` generates synthetic preview pages in `.preview/`. To uninstall, disable the plugin, exit the client and remove the plugin folder; the separate ledger remains unless you explicitly remove it.

## Credits and license

Quota data and interaction inspiration: [Agy PowerTools](https://github.com/WhiteBr1ck/agy-powertools), installed separately. This project is MIT licensed; see [LICENSE](LICENSE) and [third-party notices](THIRD_PARTY_NOTICES.md).
