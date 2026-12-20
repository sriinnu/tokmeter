# Architecture - Data Freshness, Immutability & the Daemon Model

> Last edited 2026-11-04 for 1.21.0. Sections name the release they describe
> where that matters.

This document describes how tokmeter stores history, keeps "today" live, and
serves data to its consumers (CLI, TUI, web, macOS bar, statusline, MCP)
**without re-reading the whole session corpus on every read**. It is the
reference for the freshness / immutability / memory model - the part of the
system that, when it went wrong, re-priced frozen history and exhausted RAM.

The one-line mental model, which the rest of this doc expands:

> A normal scan combines active files with sealed daily totals. The relay
> retries unfinished dates and checks late responses found in active files.

---

## 1. The stores

Tokmeter never trusts a single in-memory pass. It composes on-disk stores under
`~/.cache/tokmeter/`:

| Store | Path | Holds | Job |
|---|---|---|---|
| **Relay** | `aggregates/YYYY-MM-DD.json` | one sealed per-day rollup (totals + per-model/project/provider buckets + a 24-slot intraday `costByHour` curve + the captured rates used for estimates, `prices`) | the history source of truth; months of history in a few MB |
| **Today journal** | `today/YYYY-MM-DD.json` | the last records of every session file (or database thread) that vanished today, plus a snapshot of what was seen, saved every 5 minutes | keeps a deleted or archived thread in the day it ran in, across restarts and a daemon that was down at midnight |
| **Running-total baselines** | `cumulative-baselines.json` | per Zed thread / Mux session, its running total at the start of the day it was last used | turns a running total into that day's growth |
| **Coverage reports** | `coverage/YYYY-MM-DD.json` | session files that changed on a sealed day, carry usage, and fed no record | the morning-after check that a day isn't missing a source |
| **Daily rates** | `daily-rates/YYYY-MM-DD.json` | cards captured while a day was live | preserve prices across a restart at midnight |
| **Relay state** | `relay-state/` | retry markers, confirmed copies, original revisions, keyed response digests and bucket counts | recover missing seals and check proposed additions |
| **Record cache** | `scan-cache.json` and in-process caches | parsed records with file identity and freshness checks | reuse unchanged inputs and validate Claude append offsets. Codex reuse is process-local |
| **Summary cache** | `summary-cache.json` | the last computed summary payload | offline fallback for readers when the daemon is down - **not** a reason to re-scan |

The relay is the immutability anchor: a completed day is a small frozen file, so
yesterday's numbers cannot move under a normal scan. Today lives only in memory
(a `DailyAccumulator`) until midnight seals it into the relay.

> Historical note: before v1.5.0 the anchor was a single ~200 MB
> `history-snapshot.json` monolith (now retired to `.legacy`; a one-time
> migration splits it into per-day relay files). The monolith was re-derived on
> rollover - which re-priced history at today's rates and lost tokens on any
> partial scan (the "tokens keep depleting" bug). The relay's per-day sealing
> makes that class of bug structurally impossible.

---

## 2. Immutability: the past is frozen, only today is live

**A sealed day keeps its recorded usage and prices.** Kosha catalog changes can
reprice the open day. An older day can grow when a new receipt proves an
addition. Treat the relay state and daily rates as part of the private ledger.
Back them up together with aggregates, coverage and journals, including the
local receipt key. Keep these files private and separate from session exports.

How the code enforces it:

- **History is never re-priced on a normal scan.** `scan()` runs cost enrichment
  over *today's* records only. A sealed day keeps whatever cost was frozen when
  it sealed - including a legitimate `$0` (a model absent from kosha that day
  stays `$0` forever).
- **Seal on rollover.** When the daemon runs across midnight,
  the core reconciles stragglers using provider response IDs and per-bucket
  maxima where available. It keeps disputed days pending. Custom JSONL
  writers can share an upstream receipt using `upstream_issuer`,
  `upstream_account` and `upstream_response_id`. Include `upstream_attempt_id`
  for retries that reuse an ID. Matching counts alone cannot prove shared
  ownership across writers.
- **Today only grows (since 1.17.1).** Today is re-read every tick from the
  files present now, so a thread deleted before midnight used to fall out of
  its day, and the smaller day was what sealed. `TodayJournal`
  (`today-journal.ts`) keeps each file's last records and carries a vanished
  file's records until the seal. Shared databases (OpenCode, Kilo CLI, Zed,
  Cursor) carry per thread, keyed by `threadKey`, and only when the database
  was actually read that tick. A carried record is dropped when the live scan
  still has it (same response id, thread or fingerprint), so an archive move
  isn't counted twice. codex-desktop is never carried. The journal is on
  disk, so a restart keeps it, and the cold-start gap fill folds it in when
  the daemon missed midnight.
- **Gap fill and recovery.** Cold starts fill the trailing gap and retry
  explicitly unfinished dates behind it. An empty date alone triggers no
  repair. A missing primary can be restored from a verified confirmed copy.
  A damaged primary is quarantined for review.
- **Late arrivals.** A scan can add a new response once when the sealed
  receipt set is complete, the local proof is valid and the cost can be
  established under that day's pricing policy. Ambiguous changes and
  detected late records on older days without receipts need review.
  A scan can only detect arrivals in sources it sees.
- **Coverage check after the seal.** Once a day seals, the daemon walks each
  tool's whole data folder (all of `~/.codex`, not just the `sessions` folder
  the parser reads) for files that changed that day, carry a real token count,
  and fed no record (`coverage-check.ts`). It uses the source files of the
  records it already holds, so it re-parses nothing, and it skips databases,
  caches, logs and git checkouts. Findings become a warning and a report.
- **Rebuilds.** Under the day lock, a writer checks that the original
  revision still matches. Normal rebuilds protect known receipts and usage
  buckets across providers, projects and models. A larger total alone cannot
  justify losing a known bucket. Review disappearing records independently
  and back up the ledger before considering any forced correction.
- **Diagnostics.** The daemon's authenticated `/api/diagnostics` reports relay
  issues, coverage, refresh timing, event loop delay and reader counters.
  Use last-refresh deltas for file hits, misses and skipped candidates on
  instrumented readers. One file can emit several fault events. Reader bytes describe
  logical input or validation work and can differ from physical disk I/O.

---

## 3. The scan invariant: today + relay, nothing else

A statusline tick or a daemon refresh only needs *today* plus the already-sealed
past. There is no reason to re-read months of `rollout-*.jsonl`.

A normal `scan()` does exactly two things:

1. **`refreshFromRelay()`** - load the sealed per-day aggregates (cheap; small
   JSON files). This is all past days.
2. **`scanTodayRecords()`** - parse only today's live files into the today
   accumulator.

That's it. There is **no 14-day raw re-scan** on the hot path (it existed
before 1.8.0, re-derived already-sealed days, and blocked the daemon ~90 s on
every cold boot; cold boot is now ~250 ms).

**Today's raw scan is mtime-immune.** Parsers get a `modifiedSinceMs` watermark
(local midnight). mtime is used *only* as a cheap prefilter that can **over**-keep
 - it never drops a file, because an appended event advances mtime, so any file
with a real today-record has a today mtime. The actual drop authority is each
file's **newest event timestamp**, read from a 64 KB tail before any full parse.

> Why the event-time authority matters (the melt this fixed): editing or blanking
> an old Codex rollout bumps its mtime to "now". Under an mtime-only filter,
> hundreds of months-old files then masquerade as "today" and get fully re-parsed
> - gigabytes, pinning the daemon in GC (148% CPU) so the bar goes STALE.
> Event-time as the drop authority makes the file's real data date the truth;
> path/filename date is **not** used (a long-running session's rollout keeps its
> start-day directory but is still active today - dropping it by path would
> silently zero the user's biggest active session). The fork-dedup fan-out is
> concurrency-capped so a scan always completes instead of thrashing.

**`refreshToday()`** is the warm-path API: re-scan only today, splice onto the
in-memory recent window, leave the relay untouched. `recentRecords` accumulates
forward (today's records, carried across ticks) - it is never re-seeded from a
raw history scan. It exists only to feed the live signals; the bar's totals and
7-day chart come from the relay.

---

## 4. Pace reads the relay, not raw history

The "pace vs. typical" signal needs *typical spend by this time of day* over the
last few days. Rather than re-parse raw history for it, each sealed day carries a
**`costByHour`** curve (24 local-hour slots) written when the day seals - the
same value on the live-fold and cold-rebuild paths (guarded byte-for-byte by the
relay-accuracy tests). Pace sums each recent day's curve up to the current hour
and takes the median. Days sealed before `costByHour` existed are skipped (never
counted as `$0`, which would drag the baseline down); pace fills in as new days
seal, or via a Deep Rescan backfill.

This is the general rule: **anything a signal needs about a past day must live in
the relay**, because past days are never re-read on a normal scan.

---

## 5. Deep Rescan: the one explicit raw re-read

Deep Rescan (Hub → Data, confirm-gated) is the single path that re-reads raw
history. It is deliberately constrained:

- **Windowed.** It re-derives and overwrites only the last 30 sealed days
  (`rebuildRecentWindow`) - enough to backfill pace's curve and correct any
  recently mis-sealed day. Older days (which pace never reads) are left as-is.
  A full rebuild from scratch exists only for a first-ever cold start or an
  empty/corrupt relay.
- **Streamed.** Both rebuild paths share `foldRawIntoDays`, which walks providers
  and folds each file's records into per-day accumulators, then releases them. It
  retains response identity and recent journal evidence across files.
  Large Codex rollouts are streamed one at a time. An incomplete read
  reports a fault and can block a seal even if other files succeeded.
- **Historical prices.** Rebuilds prefer each day's stored rates.
  An older day may only have implied rates derived from its sealed cost.
  Treat uncaptured price estimates as uncertain.
- **Guarded.** The `/api/rescan` endpoint refuses when free memory is low
  (~6 GB), is POST + token-gated (CSRF/DoS), and is fire-and-forget (returns
  immediately, rebuilds in the background) so an HTTP client can't time out.

The split it encodes: **reads are reflexes, writes are deliberate.** The main
panel's Refresh is a quick today-only read; Deep Rescan - which rewrites sealed
days - lives in the Hub behind a confirm.

---

## 6. Single source of truth: one daemon, many readers

One **singleton daemon** holds the data warm in memory. The macOS bar and the
statusline read it over its local HTTP API and don't scan.

Two consumers can scan on their own. The CLI reads the daemon when a query can be
answered from its lifetime data. A query narrowed by date or project scans in its
own process, and so does any query when the daemon is down. The MCP server keeps
its own core and scans through a short-lived cache rather than asking the daemon.

Since 1.19.2, `/api/ready` is the only anonymous HTTP route. Every private
read and WebSocket upgrade requires the owner's token from
`~/.tokmeter/daemon/daemon.token`; localhost binding alone does not separate
OS accounts. Consumers read the token at request time so daemon restarts can
rotate it. The browser dashboard uses its own session cookie and a local proxy,
so the daemon token never enters browser JavaScript.

Why: scanning is expensive and memory-heavy. If each of N sessions × each refresh
tick spawns its own scan, the machine drowns in concurrent multi-GB processes
(this is what caused macOS memory-pressure reboots). One warm daemon reading once
and serving many is bounded and fast.

### Rules for readers

- **Never** call `core.scan()` on a hot path (statusline tick, bar poll). Read the
  daemon's HTTP endpoints (`/api/quick`, `/api/today`, `/api/summary`).
- If the daemon is down, **start it once** (it enforces its own PID singleton) and
  show last-known / skeleton state until it's warm - do **not** fall back to
  spawning scan subprocesses.
- Record-consuming MCP tools that genuinely need a multi-day record set request it
  explicitly (an explicit date range), since the default scan is today-only.

---

## 7. Memory model - why it stays bounded

- **The past is a stack of small sealed files** (the relay), read into compact
  per-day aggregates - not re-derived per read.
- **Today is small** and refreshed via the mtime-immune warm path.
- **One daemon** holds the warm set; readers are HTTP clients that allocate almost
  nothing.
- **The one heavy path - Deep Rescan - is windowed, streamed, and memory-guarded**
  (and the daemon child runs with a bounded V8 heap). It cannot load the whole
  corpus at once, and it refuses to start when RAM is tight.

The failure modes this design exists to prevent, all observed in the wild:

1. A hot path (statusline, bar poll) triggering a full-corpus scan in a fresh
   process, multiplied across sessions and ticks - the original kernel-panic
   cause. Fix: hot paths are *readers*, one warm *writer*.
2. mtime-masquerade re-parsing gigabytes of old files as "today" - the STALE-bar
   melt. Fix: event-time drop authority + concurrency cap (§3).
3. A full-history rescan holding the whole corpus in memory, stacked on other
   memory hogs, OOM-rebooting the box. Fix: windowed + streamed + guarded rescan
   (§5).

---

## Related ADRs

- [ADR 0001: Desktop Dashboard Strategy, Wire Contracts & React Isolation](./adr/0001-desktop-dashboard-strategy.md) — Canonical role split between `packages/web` and `packages/macos-bar`, shared core wire types, cross-language daemon contract checks, and React 18/19 workspace boundaries.
