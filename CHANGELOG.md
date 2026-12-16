# Changelog

## 1.5.0 — 2026-12-16

- Show three consistent estimates in the overview, both quota windows, history and text summaries. Separate local use from concurrent and idle usage by others.
- Price model input, cache reads and output separately. Account for historical Carbon weights and learn the conversion from repeated observations for each account and pool.
- Reconcile delayed charges, reservations and credits. Cross-check compacted weekly readings against five-hour evidence. Keep missing or conflicting usage unassigned.
- Add public reset monitoring, weekly activation reminders, manual activation and a compact layout with striped stale readings.
- Archive changed inputs in the resident service and retire blocking invocation and stop hooks. Existing ledgers and account notes are retained.
- Require Agy PowerTools for fresh Antigravity data. The release archive includes the built UI and synthetic screenshots.

## 1.4.2 — 2026-11-30

First public release as `agy-quota-split`.

- Antigravity-only plugin; requires PowerTools for quota data
- Unified sidebar and top-right quota panel, three-account overview and independent expansion controls
- Full-quota snapshots, unknown reset times, stale data labels and current-account selection
- Conserved progress-bar totals after rebounds; missing counters remain unattributed
- Snapshot freshness and cycle ordering, independent ledger, concurrent write protection and atomic saves
- Public documentation and light/dark screenshots generated entirely from synthetic data
