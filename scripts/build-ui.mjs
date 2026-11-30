import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = join(__dirname, '..');
const entryPath = join(rootDir, 'src', 'app-entry.mjs');
const outHtmlPath = join(rootDir, 'dist', 'app.html');

const result = await esbuild.build({
  entryPoints: [entryPath],
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['es2022'],
  write: false
});

const jsCode = result.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');

const css = `
:root {
  --quota-background-primary: #fff;
  --quota-background-secondary: #f7f8fa;
  --quota-text-primary: #1f2328;
  --quota-text-secondary: #6b7280;
  --quota-border-primary: #0f172a16;
  --quota-scroll-thumb: rgba(100, 116, 139, 0.22);
  --quota-scroll-hover: rgba(100, 116, 139, 0.4);
}
:root[data-theme="dark"] {
  --quota-background-primary: #202124;
  --quota-background-secondary: #292b2e;
  --quota-text-primary: #eee;
  --quota-text-secondary: #b8bcc4;
  --quota-border-primary: #ffffff20;
  --quota-scroll-thumb: rgba(203, 213, 225, 0.22);
  --quota-scroll-hover: rgba(203, 213, 225, 0.4);
}
.panel-heading {
  position: sticky;
  top: 0;
  z-index: 1;
  height: 48px;
  padding: 0 48px 0 16px;
  display: flex;
  align-items: center;
  gap: 8px;
  border-bottom: 1px solid var(--quota-border-primary);
  background: var(--quota-background-primary);
  font-size: 15px;
  font-weight: 600;
}
.panel-heading svg { width: 16px; height: 16px; color: var(--quota-text-secondary); }
* {
  box-sizing: border-box;
  font-family: "Poppins", "MiSans Codex Soft", "MiSans", "MiSans VF", "HarmonyOS Sans SC", "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif !important;
}
html, body {
  margin: 0;
  padding: 0;
  background: var(--color-background-secondary, #f5f6f8);
  color: var(--color-text-primary, #1f2328);
  font-size: 13px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
/* Keep native scrolling, with only a quiet position indicator at the edge. */
html { scrollbar-width: auto; scrollbar-color: auto; }
::-webkit-scrollbar { width: 4px; height: 4px; background: transparent; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb { background: var(--quota-scroll-thumb); border-radius: 999px; }
::-webkit-scrollbar-thumb:hover { background: var(--quota-scroll-hover); }
::-webkit-scrollbar-button { display: none; width: 0; height: 0; }
::-webkit-scrollbar-corner { background: transparent; }
.num { font-variant-numeric: tabular-nums; }
.strong { font-weight: 600; }
.wrap {
  padding: 14px 12px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--color-border-primary, rgba(128,128,128,0.18));
}
.brand { display: flex; flex-direction: column; gap: 1px; }
.title { font-size: 15px; font-weight: 600; letter-spacing: -0.01em; }
.tiny { font-size: 11px; }
.muted { color: var(--color-text-secondary, #6b7280); }
.self-text { color: #2563eb; }
.other-text { color: #d97706; }
.warn-text { color: #d97706; }
.danger-text { color: #dc2626; }

.btn {
  border: 1px solid var(--color-border-primary, rgba(128,128,128,0.26));
  background: var(--color-background-secondary, rgba(128,128,128,0.06));
  color: var(--color-text-primary, inherit);
  border-radius: 7px;
  padding: 4px 11px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: opacity 0.15s ease;
}
.btn:hover:not(:disabled) { opacity: 0.82; }
.btn:disabled { opacity: 0.5; cursor: default; }

.selector-block { display: flex; flex-direction: column; gap: 6px; }
.pill-group {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  padding: 3px;
  border-radius: 9px;
  background: var(--color-background-secondary, rgba(128,128,128,0.07));
  border: 1px solid var(--color-border-primary, rgba(128,128,128,0.16));
}
.pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: none;
  background: transparent;
  color: var(--color-text-secondary, #6b7280);
  padding: 4px 9px;
  border-radius: 6px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pill:hover { color: var(--color-text-primary, inherit); }
.pill.active {
  background: var(--color-background-primary, #ffffff);
  color: var(--color-text-primary, #111827);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(0,0,0,0.08);
}
.live-dot { width: 6px; height: 6px; border-radius: 50%; background: #10b981; flex-shrink: 0; }
.due-dot { width: 6px; height: 6px; border-radius: 50%; background: #f59e0b; flex-shrink: 0; }

.acct-subbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 0 2px;
  font-size: 11px;
}
.acct-sub-left {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}
.acct-email { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.renew-meta { display: inline-flex; align-items: center; gap: 4px; }
.link-btn {
  border: none;
  background: transparent;
  color: #3b82f6;
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
  padding: 0 2px;
  flex-shrink: 0;
}
.link-btn:hover { text-decoration: underline; }

.meta-form { display: flex; flex-direction: column; gap: 5px; }
.meta-form-row { display: flex; align-items: center; gap: 5px; }
.field-input {
  flex: 1;
  min-width: 0;
  font-size: 11.5px;
  padding: 4px 7px;
  border-radius: 6px;
  border: 1px solid var(--color-border-primary, rgba(128,128,128,0.32));
  background: var(--color-background-primary, #ffffff);
  color: var(--color-text-primary, inherit);
  outline: none;
}
.field-input:focus { border-color: #3b82f6; }
.mini-btn {
  border: 1px solid var(--color-border-primary, rgba(128,128,128,0.28));
  background: var(--color-background-secondary, rgba(128,128,128,0.08));
  color: var(--color-text-primary, inherit);
  border-radius: 6px;
  padding: 4px 8px;
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
  flex-shrink: 0;
}
.mini-btn.primary { background: #2563eb; border-color: #2563eb; color: #ffffff; }

.pool-row { display: flex; gap: 6px; }
.pool-tab {
  border: 1px solid var(--color-border-primary, rgba(128,128,128,0.2));
  background: transparent;
  color: var(--color-text-secondary, #6b7280);
  padding: 4px 11px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
.pool-tab:hover { color: var(--color-text-primary, inherit); }
.pool-tab.active {
  background: rgba(59, 130, 246, 0.12);
  border-color: rgba(59, 130, 246, 0.45);
  color: #2563eb;
  font-weight: 600;
}

.card {
  border-radius: 12px;
  border: 1px solid var(--color-border-primary, rgba(15, 23, 42, 0.08));
  background: var(--color-background-primary, #ffffff);
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04), 0 4px 12px rgba(15, 23, 42, 0.04);
  padding: 11px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.row { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.row-left { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.card-title { font-weight: 600; font-size: 13px; }
.period-pill {
  font-size: 10px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 5px;
  letter-spacing: 0.02em;
  background: var(--color-background-secondary, #f1f3f5);
  border: 1px solid var(--color-border-primary, rgba(15, 23, 42, 0.1));
  color: var(--color-text-secondary, #4b5563);
}
.tag {
  font-size: 10px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 999px;
  white-space: nowrap;
}
.tag-warn { background: rgba(245, 158, 11, 0.16); color: #d97706; }
.tag-danger { background: rgba(220, 38, 38, 0.14); color: #dc2626; }
.tag-info { background: rgba(59, 130, 246, 0.14); color: #2563eb; }

.reset-chip { font-size: 11px; white-space: nowrap; }

.pace-box {
  display: grid;
  grid-template-columns: 1fr 1px 1fr;
  align-items: center;
  padding: 7px 4px;
  border-radius: 8px;
  background: var(--color-background-secondary, #f7f8fa);
  border: 1px solid var(--color-border-primary, rgba(15, 23, 42, 0.06));
}
.pace-col {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 0 10px;
  min-width: 0;
}
.pace-val-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.pace-divider {
  width: 1px;
  height: 32px;
  background: var(--color-border-primary, rgba(15, 23, 42, 0.1));
}
.pace-k { font-size: 10.5px; color: var(--color-text-secondary, #6b7280); }
.pace-v { font-size: 17px; font-weight: 600; line-height: 1.15; letter-spacing: -0.02em; }
.pace-sub { font-size: 10.5px; white-space: nowrap; }
.pace-pill {
  font-size: 10px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 999px;
  border: 1px solid transparent;
  line-height: 1.35;
  white-space: nowrap;
}
.pace-pill.is-save {
  background: rgba(16, 185, 129, 0.12);
  border-color: rgba(16, 185, 129, 0.32);
  color: #059669;
}
.pace-pill.is-over {
  background: rgba(239, 68, 68, 0.1);
  border-color: rgba(239, 68, 68, 0.3);
  color: #dc2626;
}
.pace-pill.is-neutral {
  background: rgba(148, 163, 184, 0.15);
  color: var(--color-text-secondary, #6b7280);
}

.h5-metrics .metric-cell { padding: 10px 10px; gap: 5px; min-width: 0; }
.h5-metrics .metric-v { font-size: 19px; letter-spacing: -0.02em; }
.h5-metrics .metric-sub { overflow-wrap: anywhere; }

.seg-bar-wrap {
  position: relative;
  width: 100%;
  padding: 1px 0;
}
.seg-bar {
  display: flex;
  height: 7px;
  width: 100%;
  border-radius: 999px;
  overflow: hidden;
  background: rgba(15, 23, 42, 0.08);
}
.time-marker {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 2px;
  margin-left: -1px;
  border-radius: 2px;
  background: var(--color-text-primary, #1f2328);
  opacity: 0.45;
  pointer-events: auto;
}
.seg-self, .seg-other, .seg-untracked { flex-shrink: 0; }
.seg-self { background: #3b82f6; height: 100%; transition: width 0.25s ease; }
.seg-other { background: #f59e0b; height: 100%; transition: width 0.25s ease; }
.seg-untracked {
  background: repeating-linear-gradient(
    -45deg,
    rgba(148,163,184,0.45),
    rgba(148,163,184,0.45) 4px,
    rgba(148,163,184,0.18) 4px,
    rgba(148,163,184,0.18) 8px
  );
  height: 100%;
}

.metrics-grid { display: grid; gap: 6px; }
.metrics-grid.cols-3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.metrics-grid.cols-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.metric-cell {
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 6px 8px;
  border-radius: 8px;
  background: var(--color-background-secondary, #f7f8fa);
  border: 1px solid var(--color-border-primary, rgba(15, 23, 42, 0.06));
}
.metric-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
}
.metric-k { display: inline-flex; align-items: center; gap: 4px; font-size: 10.5px; color: var(--color-text-secondary, #6b7280); }
.metric-sub { font-size: 10px; }
.metric-v { font-size: 13px; font-weight: 600; line-height: 1.2; }
.dot { display: inline-block; width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0; }
.dot.self { background: #3b82f6; }
.dot.other { background: #f59e0b; }
.dot.untracked { background: #94a3b8; }

.est-box {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  font-size: 11px;
  line-height: 1.4;
  padding: 5px 8px;
  border-radius: 7px;
  background: var(--color-background-secondary, #f7f8fa);
  border: 1px solid var(--color-border-primary, rgba(15, 23, 42, 0.06));
  color: var(--color-text-secondary, #4b5563);
}
.est-label { font-weight: 600; color: var(--color-text-primary, inherit); }
.sep { opacity: 0.45; }

.seg-section { display: flex; flex-direction: column; gap: 7px; padding-top: 2px; }
.section-label { font-size: 12px; font-weight: 600; color: var(--color-text-secondary, #6b7280); }
.mini-tabs { display: flex; gap: 4px; }
.mini-tab {
  border: 1px solid var(--color-border-primary, rgba(128,128,128,0.2));
  background: transparent;
  color: var(--color-text-secondary, #6b7280);
  border-radius: 6px;
  padding: 2px 8px;
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
}
.mini-tab.active {
  background: var(--color-background-secondary, rgba(128,128,128,0.14));
  color: var(--color-text-primary, inherit);
  font-weight: 600;
}

.seg-list { display: flex; flex-direction: column; gap: 5px; }
.seg-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 11.5px;
  padding: 6px 8px;
  border-radius: 8px;
  background: var(--color-background-secondary, rgba(128,128,128,0.05));
  border: 1px solid var(--color-border-primary, rgba(128,128,128,0.14));
  flex-wrap: wrap;
}
.seg-row.is-surge {
  border-color: rgba(220, 38, 38, 0.32);
  background: rgba(220, 38, 38, 0.04);
}
.seg-left, .seg-right { display: flex; align-items: center; gap: 5px; }
.seg-badge { font-size: 10.5px; font-weight: 600; padding: 1px 6px; border-radius: 5px; }
.seg-badge.is-self { background: rgba(59, 130, 246, 0.14); color: #2563eb; }
.seg-badge.is-other { background: rgba(245, 158, 11, 0.16); color: #d97706; }
.seg-delta { font-weight: 600; }

.hist-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 4px;
  border-top: 1px solid var(--color-border-primary, rgba(128,128,128,0.16));
}
.hist-body { display: none; }
.hist-section.is-open .hist-body { display: block; }
.hist-toggle {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  border: none;
  background: transparent;
  color: var(--color-text-secondary, #6b7280);
  padding: 3px 2px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
.hist-toggle:hover { color: var(--color-text-primary, inherit); }
.hist-list { display: flex; flex-direction: column; gap: 5px; }
.hist-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 11.5px;
  padding: 6px 8px;
  border-radius: 8px;
  background: var(--color-background-secondary, rgba(128,128,128,0.04));
  border: 1px solid var(--color-border-primary, rgba(128,128,128,0.14));
}
.hist-left, .hist-right { display: flex; align-items: center; gap: 5px; }

.empty-seg {
  font-size: 11.5px;
  padding: 9px;
  text-align: center;
  border-radius: 8px;
  border: 1px dashed var(--color-border-primary, rgba(128,128,128,0.24));
}
.err-banner {
  font-size: 12px;
  padding: 6px 9px;
  border-radius: 7px;
  background: rgba(220, 38, 38, 0.12);
  color: #dc2626;
}

/* Structural wrappers: keep narrow side-pane identical to v1.2.4 */
.overview-section { display: none; }
[data-overview-more][hidden],
[data-overview-extra][hidden] { display: none !important; }
.overview-actions { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 8px; margin-left: auto; }
.overview-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 28px;
  padding: 4px 10px;
  border: 1px solid var(--color-border-primary, rgba(15,23,42,0.12));
  border-radius: 8px;
  background: var(--color-background-primary, #ffffff);
  color: var(--color-text-secondary, #6b7280);
  font-size: 11px;
  font-weight: 500;
  line-height: 18px;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 150ms ease, border-color 150ms ease, color 150ms ease;
}
.overview-toggle:hover { color: var(--color-text-primary, #1f2328); border-color: rgba(100,116,139,0.4); background: var(--color-background-secondary, #f5f6f8); }
.overview-toggle[aria-expanded="true"] { color: var(--color-text-primary, #1f2328); border-color: rgba(59,130,246,0.32); background: rgba(59,130,246,0.08); }
.overview-count { display: inline-flex; align-items: center; justify-content: center; min-width: 17px; height: 17px; padding: 0 4px; border-radius: 5px; background: rgba(100,116,139,0.1); font-size: 10px; font-variant-numeric: tabular-nums; }
.overview-toggle:focus-visible { outline: 2px solid #3b82f6; outline-offset: 2px; }
.overview-toggle svg { transition: transform 150ms ease; }
.overview-toggle[aria-expanded="true"] svg { transform: rotate(180deg); }
@media (prefers-reduced-motion: reduce) { .overview-toggle, .overview-toggle svg { transition: none; } }
.detail-toolbar {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.cards-grid,
.bottom-grid {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

/* Wide full-page dashboard (>= 760px, e.g. left sidebar Plugins -> 拼车额度) */
@media (min-width: 760px) {
  .wrap {
    max-width: 1120px;
    margin: 0 auto;
    padding: 20px 24px 28px;
    gap: 16px;
  }
  .title { font-size: 17px; }

  .overview-section {
    display: flex;
    flex-direction: column;
    gap: 9px;
  }
  .overview-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 0 2px;
  }
  .overview-grid {
    display: grid;
    grid-template-columns: repeat(var(--account-columns, 3), minmax(0, 1fr));
    gap: 12px;
  }
  .ov-card {
    min-width: 0;
    width: 100%;
    text-align: left;
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 13px 14px;
    border-radius: 12px;
    background: var(--color-background-primary, #ffffff);
    color: var(--color-text-primary, inherit);
    border: 1px solid var(--color-border-primary, rgba(15, 23, 42, 0.08));
    box-shadow: 0 2px 8px rgba(15, 23, 42, 0.045), 0 1px 2px rgba(15, 23, 42, 0.03);
    cursor: pointer;
    transition: border-color 0.15s ease, box-shadow 0.15s ease, transform 0.12s ease;
  }
  .ov-card:hover {
    border-color: rgba(59, 130, 246, 0.35);
    box-shadow: 0 4px 12px rgba(15, 23, 42, 0.065), 0 1px 3px rgba(15, 23, 42, 0.04);
  }
  .ov-card.active {
    border-color: rgba(59, 130, 246, 0.65);
    box-shadow: 0 0 0 1px rgba(59, 130, 246, 0.22), 0 4px 14px rgba(37, 99, 235, 0.08);
  }
  .ov-card-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .ov-card-title-wrap {
    max-width: 100%;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .ov-card-title {
    font-size: 13.5px;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ov-active-tag {
    font-size: 10px;
    font-weight: 600;
    padding: 1px 6px;
    border-radius: 999px;
    background: rgba(16, 185, 129, 0.12);
    color: #059669;
    flex-shrink: 0;
  }
  .ov-pools {
    display: flex;
    flex-direction: column;
    gap: 9px;
  }
  .ov-pool-item {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .ov-pool-row,
  .ov-pool-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .ov-pool-name {
    font-size: 11.5px;
    font-weight: 500;
    color: var(--color-text-secondary, #6b7280);
  }
  .ov-pool-top { flex-wrap: wrap; }
  .ov-reset {
    flex: 1 0 auto;
    font-size: 9.5px;
    color: var(--color-text-secondary, #6b7280);
    white-space: nowrap;
  }
  .ov-pool-metrics {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    margin-left: auto;
    flex-shrink: 0;
  }
  .ov-remain {
    font-size: 13px;
    font-weight: 700;
    letter-spacing: -0.01em;
  }
  .ov-bar-track {
    position: relative;
    height: 5px;
    border-radius: 999px;
    background: var(--color-background-secondary, rgba(128,128,128,0.14));
    overflow: hidden;
    display: flex;
  }
  .ov-time-marker {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 2px;
    background: var(--color-text-primary, #1f2328);
    opacity: 0.55;
    transform: translateX(-1px);
  }
  .ov-pool-sub {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 10.5px;
  }

  .detail-toolbar {
    flex-direction: row;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    padding: 10px 14px;
    border-radius: 12px;
    background: var(--color-background-primary, #ffffff);
    border: 1px solid var(--color-border-primary, rgba(15, 23, 42, 0.08));
    box-shadow: 0 2px 8px rgba(15, 23, 42, 0.04), 0 1px 2px rgba(15, 23, 42, 0.025);
  }
  .detail-toolbar .selector-block {
    flex: 1;
    min-width: 0;
  }
  .detail-toolbar .narrow-only-pills {
    display: none;
  }
  .detail-toolbar .acct-subbar {
    padding: 0;
    justify-content: flex-start;
    gap: 10px;
    font-size: 12px;
  }
  .detail-toolbar .meta-form {
    flex-direction: row;
    align-items: center;
    flex-wrap: wrap;
  }
  .detail-toolbar .pool-row {
    flex-shrink: 0;
  }

  .cards-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 14px;
    align-items: stretch;
  }
  .cards-grid .card {
    padding: 15px 16px;
    justify-content: flex-start;
  }

  .bottom-grid {
    display: grid;
    grid-template-columns: 1.25fr 1fr;
    gap: 14px;
    align-items: start;
  }
  .bottom-grid .seg-section,
  .bottom-grid .hist-section {
    padding: 14px 15px;
    border-radius: 12px;
    background: var(--color-background-primary, #ffffff);
    border: 1px solid var(--color-border-primary, rgba(15, 23, 42, 0.08));
    box-shadow: 0 2px 8px rgba(15, 23, 42, 0.045), 0 1px 2px rgba(15, 23, 42, 0.03);
    border-top: 1px solid var(--color-border-primary, rgba(15, 23, 42, 0.08));
  }
  .bottom-grid .hist-toggle {
    cursor: default;
    padding: 0;
    color: var(--color-text-primary, inherit);
    font-weight: 600;
  }
  .bottom-grid .hist-toggle-hint {
    display: none;
  }
  .bottom-grid .hist-body {
    display: block;
    margin-top: 4px;
  }
  .bottom-grid .seg-row,
  .bottom-grid .hist-row {
    background: var(--color-background-secondary, #f8f9fb);
  }
}
`;

// Private tokens prevent host MCP style variables from changing only one entrypoint.
const panelCss = css.replaceAll('--color-', '--quota-');
const logo = readFileSync(join(rootDir, 'assets', 'logo-toolbar.svg'), 'utf8');
const revision = createHash('sha256').update(panelCss).update(jsCode).update(logo).digest('hex').slice(0, 16);
const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="quota-panel-revision" content="${revision}" />
  <title>拼车额度</title>
  <style>${panelCss}</style>
</head>
<body>
  <header class="panel-heading">${logo}<span>拼车额度</span></header>
  <div id="root"></div>
  <script>${jsCode}</script>
</body>
</html>
`;

mkdirSync(dirname(outHtmlPath), { recursive: true });
writeFileSync(outHtmlPath, html, 'utf8');
console.log(`Built ${outHtmlPath} (${Buffer.byteLength(html, 'utf8')} bytes)`);
