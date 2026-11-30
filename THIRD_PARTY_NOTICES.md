# Third-party notices

This inventory accompanies Agy Quota Split 1.4.2. The project's own MIT license does not replace the licenses of the components listed below.

## Scope and provenance

- Audited against the installed packages matching `package-lock.json` on 2026-11-30, on Windows x64. All 17 installed dependency packages are listed, including build-only and non-bundled packages. Optional binaries for other operating systems recorded in the lockfile were not installed and are not redistributed here.
- The frontend dependency graph was checked with an in-memory esbuild build of `src/app-entry.mjs`, using the bundling, minification, IIFE and ES2022 settings in `scripts/build-ui.mjs`, with `write: false` and `metafile: true`. Eight installed packages occur in that graph. Entries describe component inclusion, not a claim that every file or export survives tree-shaking.
- SDK source maps and embedded module markers also identify `content-type@1.0.5` and `@cfworker/json-schema@4.1.1`. These are embedded implementation dependencies and do not appear as separate installed packages. Their original licenses are included separately.
- Original license files below are copied byte-for-byte, including copyright holders and any upstream author contact details. Those public upstream attributions are not Agy Quota Split user-account data. No third-party implementation source is copied into `licenses/`.
- No separately named NOTICE, COPYING or COPYRIGHT file was found in the installed package distributions. All discovered original LICENSE files are preserved. Embedded `content-type` attribution is also retained by the current frontend build.

## MCP SDK licensing transition

The installed LICENSE files for `@modelcontextprotocol/ext-apps`, `@modelcontextprotocol/client` and `@modelcontextprotocol/core` contain the upstream MIT-to-Apache-2.0 transition statement, the Apache-2.0 terms and the retained MIT terms. Preserve each complete file; do not replace it with a generic MIT license or infer a single license from package metadata. In particular, ext-apps metadata says MIT while its distributed LICENSE contains this transition statement. The upstream files also describe CC-BY-4.0 for documentation and link to its full terms; this distribution does not copy SDK documentation.

## Components

| Component | Version | License information | Role | Original license |
| --- | --- | --- | --- | --- |
| `@esbuild/win32-x64` | 0.28.2 | MIT | Build tool platform binary only; not included in frontend bundle | [esbuild--win32-x64-0.28.2-LICENSE.md](licenses/esbuild--win32-x64-0.28.2-LICENSE.md) |
| `@modelcontextprotocol/client` | 2.4.0 | Apache-2.0 / retained MIT contributions; see transition notice | Frontend build graph | [modelcontextprotocol--client-2.4.0-LICENSE](licenses/modelcontextprotocol--client-2.4.0-LICENSE) |
| `@modelcontextprotocol/core` | 2.4.0 | Apache-2.0 / retained MIT contributions; see transition notice | Frontend build graph | [modelcontextprotocol--core-2.4.0-LICENSE](licenses/modelcontextprotocol--core-2.4.0-LICENSE) |
| `@modelcontextprotocol/ext-apps` | 2.0.4 | Apache-2.0 / retained MIT contributions; see transition notice | Frontend build graph | [modelcontextprotocol--ext-apps-2.0.4-LICENSE](licenses/modelcontextprotocol--ext-apps-2.0.4-LICENSE) |
| `@standard-schema/spec` | 1.1.0 | MIT | Installed dependency; not in frontend build graph | [standard-schema--spec-1.1.0-LICENSE](licenses/standard-schema--spec-1.1.0-LICENSE) |
| `cross-spawn` | 7.1.2 | MIT | Installed dependency; not in frontend build graph | [cross-spawn-7.1.2-LICENSE](licenses/cross-spawn-7.1.2-LICENSE) |
| `esbuild` | 0.28.2 | MIT | Build tool only; not included in frontend bundle | [esbuild-0.28.2-LICENSE.md](licenses/esbuild-0.28.2-LICENSE.md) |
| `eventsource` | 3.0.7 | MIT | Frontend build graph | [eventsource-3.0.7-LICENSE](licenses/eventsource-3.0.7-LICENSE) |
| `eventsource-parser` | 3.1.1 | MIT | Frontend build graph | [eventsource-parser-3.1.1-LICENSE](licenses/eventsource-parser-3.1.1-LICENSE) |
| `isexe` | 2.0.0 | ISC | Installed dependency; not in frontend build graph | [isexe-2.0.0-LICENSE](licenses/isexe-2.0.0-LICENSE) |
| `jose` | 6.2.18 | MIT | Frontend build graph | [jose-6.2.18-LICENSE.md](licenses/jose-6.2.18-LICENSE.md) |
| `path-key` | 3.1.1 | MIT | Installed dependency; not in frontend build graph | [path-key-3.1.1-license](licenses/path-key-3.1.1-license) |
| `pkce-challenge` | 5.0.2 | MIT | Frontend build graph | [pkce-challenge-5.0.2-LICENSE](licenses/pkce-challenge-5.0.2-LICENSE) |
| `shebang-command` | 2.0.0 | MIT | Installed dependency; not in frontend build graph | [shebang-command-2.0.0-license](licenses/shebang-command-2.0.0-license) |
| `shebang-regex` | 3.0.0 | MIT | Installed dependency; not in frontend build graph | [shebang-regex-3.0.0-license](licenses/shebang-regex-3.0.0-license) |
| `which` | 2.0.2 | ISC | Installed dependency; not in frontend build graph | [which-2.0.2-LICENSE](licenses/which-2.0.2-LICENSE) |
| `zod` | 4.6.7 | MIT | Frontend build graph | [zod-4.6.7-LICENSE](licenses/zod-4.6.7-LICENSE) |
| `content-type` | 1.0.5 | MIT | Embedded in the SDK; frontend build graph | [content-type-1.0.5-LICENSE](licenses/content-type-1.0.5-LICENSE) |
| `@cfworker/json-schema` | 4.1.1 | MIT | Embedded in the SDK; frontend build graph | [cfworker--json-schema-4.1.1-LICENSE.md](licenses/cfworker--json-schema-4.1.1-LICENSE.md) |

## Build tooling

`esbuild` and `@esbuild/win32-x64` are build tools, not code embedded in the frontend output. The platform package declares MIT and contains no separate LICENSE file; its entry preserves the matching esbuild 0.28.2 MIT license from the wrapper package. The plugin release does not need or redistribute these tool binaries or `node_modules/`. Listing their licenses does not mean they are bundled into `dist/app.html`.

## External data provider

[Agy PowerTools](https://github.com/WhiteBr1ck/agy-powertools) supplies local quota data and provided interaction inspiration. It is installed separately. Agy Quota Split does not bundle PowerTools code; the PowerTools implementation and its documentation are not copied into this license collection.

## Redistribution and updates

Keep this notice and the complete `licenses/` directory beside the project's own LICENSE in source distributions and release ZIPs containing the bundled frontend. Retain embedded copyright/license comments when rebuilding. Recheck the installed dependency versions, embedded SDK dependencies and their original license/NOTICE files when updating the lockfile or build entry point. This inventory is version-specific and does not certify unreviewed future release artifacts.

## Original sources and SHA-256 checksums

Local paths below refer to the installed package snapshot used for this audit. The content-type archive is the exact published version; its archive SHA-1 was checked against npm metadata. The cfworker npm archive omits a license file, so its original LICENSE.md was obtained from the exact upstream git commit recorded by npm for version 4.1.1.

| Original copy | Source | SHA-256 of copied bytes |
| --- | --- | --- |
| [esbuild--win32-x64-0.28.2-LICENSE.md](licenses/esbuild--win32-x64-0.28.2-LICENSE.md) | `node_modules/esbuild/LICENSE.md` | `b40ec5baec7bb34fa5b1c09521fa3cd52d5fad7adafed74932a2010d3612a681` |
| [modelcontextprotocol--client-2.4.0-LICENSE](licenses/modelcontextprotocol--client-2.4.0-LICENSE) | `node_modules/@modelcontextprotocol/client/LICENSE` | `0382b0057770ca05e9c350a50aa3b1c1fea84da0bc81d723bf00b9aa841be58a` |
| [modelcontextprotocol--core-2.4.0-LICENSE](licenses/modelcontextprotocol--core-2.4.0-LICENSE) | `node_modules/@modelcontextprotocol/core/LICENSE` | `0382b0057770ca05e9c350a50aa3b1c1fea84da0bc81d723bf00b9aa841be58a` |
| [modelcontextprotocol--ext-apps-2.0.4-LICENSE](licenses/modelcontextprotocol--ext-apps-2.0.4-LICENSE) | `node_modules/@modelcontextprotocol/ext-apps/LICENSE` | `0382b0057770ca05e9c350a50aa3b1c1fea84da0bc81d723bf00b9aa841be58a` |
| [standard-schema--spec-1.1.0-LICENSE](licenses/standard-schema--spec-1.1.0-LICENSE) | `node_modules/@standard-schema/spec/LICENSE` | `653b779005a3a4d64a7288c940f7b9a0e8f0b1e0375f6aa6af9473caf131e564` |
| [cross-spawn-7.1.2-LICENSE](licenses/cross-spawn-7.1.2-LICENSE) | `node_modules/cross-spawn/LICENSE` | `aaa78451b6fecd1b9c4594c796c133c0e90cad100372ff8bc6de615e9ef9adf1` |
| [esbuild-0.28.2-LICENSE.md](licenses/esbuild-0.28.2-LICENSE.md) | `node_modules/esbuild/LICENSE.md` | `b40ec5baec7bb34fa5b1c09521fa3cd52d5fad7adafed74932a2010d3612a681` |
| [eventsource-3.0.7-LICENSE](licenses/eventsource-3.0.7-LICENSE) | `node_modules/eventsource/LICENSE` | `f683a72ffe6a9675b5507af22fe0f448d8c8de3da1e14f139d370a7e6a54a23e` |
| [eventsource-parser-3.1.1-LICENSE](licenses/eventsource-parser-3.1.1-LICENSE) | `node_modules/eventsource-parser/LICENSE` | `835eb611a23301b27115ca1be9f754c876e643ceb7fe63049c6b50609a1cafeb` |
| [isexe-2.0.0-LICENSE](licenses/isexe-2.0.0-LICENSE) | `node_modules/isexe/LICENSE` | `4ec3d4c66cd87f5c8d8ad911b10f99bf27cb00cdfcff82621956e379186b016b` |
| [jose-6.2.18-LICENSE.md](licenses/jose-6.2.18-LICENSE.md) | `node_modules/jose/LICENSE.md` | `8078b0829d6c3e9ecde2f003e1966e4cad3efc6e7a640efbab0313cc166b1af1` |
| [path-key-3.1.1-license](licenses/path-key-3.1.1-license) | `node_modules/path-key/license` | `48da2f39e100d4085767e94966b43f4fa95ff6a0698fba57ed460914e35f94a0` |
| [pkce-challenge-5.0.2-LICENSE](licenses/pkce-challenge-5.0.2-LICENSE) | `node_modules/pkce-challenge/LICENSE` | `feb87a2e0c305de3464cc44077da5393c52d8ca6362d37427157d04ec6f4510d` |
| [shebang-command-2.0.0-license](licenses/shebang-command-2.0.0-license) | `node_modules/shebang-command/license` | `69dee148a2cc470554dfa7142e830662062394d0fe67cddd379aba90dc60d6b3` |
| [shebang-regex-3.0.0-license](licenses/shebang-regex-3.0.0-license) | `node_modules/shebang-regex/license` | `48da2f39e100d4085767e94966b43f4fa95ff6a0698fba57ed460914e35f94a0` |
| [which-2.0.2-LICENSE](licenses/which-2.0.2-LICENSE) | `node_modules/which/LICENSE` | `4ec3d4c66cd87f5c8d8ad911b10f99bf27cb00cdfcff82621956e379186b016b` |
| [zod-4.6.7-LICENSE](licenses/zod-4.6.7-LICENSE) | `node_modules/zod/LICENSE` | `3f1189b28e3866e0d979968d466b78f813f76827cfdca1fbb124cc0a5c8841f8` |
| [content-type-1.0.5-LICENSE](licenses/content-type-1.0.5-LICENSE) | [https://registry.npmjs.org/content-type/-/content-type-1.0.5.tgz (package/LICENSE)](https://registry.npmjs.org/content-type/-/content-type-1.0.5.tgz) | `257aed98914108e91a337912727b6a802eef218248507f74b76faffaff517a38` |
| [cfworker--json-schema-4.1.1-LICENSE.md](licenses/cfworker--json-schema-4.1.1-LICENSE.md) | [https://raw.githubusercontent.com/cfworker/cfworker/5409fdc2bd144f68e8b28c61c71fcb16600000a6/LICENSE.md](https://raw.githubusercontent.com/cfworker/cfworker/5409fdc2bd144f68e8b28c61c71fcb16600000a6/LICENSE.md) | `376944252ab78ca6b41aee44ddea8894927ee67891e77e61eb9d59af63e35094` |
