# LSP server queue: design note (work item W1070)

Status: design, 2026-12-02 (UTC). Author: harness engineer for W1070.
Scope: the daemon's shared language-server module (`packages/coding-agent/src/daemon/modules/lsp.ts`) and its client connector (`packages/coding-agent/src/lsp/client.ts`, `connectSharedLspTransport`).

## Why

The USER, 2026-12-02: "Since LSp used by coding agents, turn back on. When is LSP queue going to be ready?"
Reading (assumption, not confirmed by the USER): keep code lookup on for agents, but put a machine-wide limit on how many language servers run at once, so TypeScript servers stop eating memory.

## Baseline (measured 2026-12-02 ~04:50Z)

All counts cover the 24 h before 2026-12-02T04:50Z unless stated.

| # | Fact | Value | Tag | How it was produced |
|---|---|---|---|---|
| B1 | `lsp` tool calls | 606 in 85 session files across 30 omp processes (also 606 in the CoS's exact window 2026-12-01T04:31:55Z–2026-12-02T04:31:55Z) | #M | Scan of `~/.omp/agent/sessions/**/*.jsonl` (subagent logs included), assistant `toolCall` with `name == "lsp"`, deduplicated by call id (606 lines = 606 ids, so no double counting). |
| B2 | Code-file `write` calls (TS/JS/Py/Rs/Go), which also start servers via diagnostics-on-write | 304 | #M | Same scan, `name == "write"` with a code extension. Subagents skip this path (`subagentLspWritethroughSettings`, `task/executor.ts:1245-1252`). |
| B3 | `lsp` call latency (call → result) | p50 0.32 s, p90 12.8 s, p99 16.6 s, max 42.1 s | #M | Same scan, `toolResult` timestamp minus `toolCall` timestamp. |
| B4 | Timeouts at the language server | `lsp` tool: 1 (at 15 s). `write` tool (diagnostics after a code write): 8 unique results "LSP diagnostics timed out after 120s" in the CoS's window | #M | Result text matching `timed out`, matched to its call by `toolCallId`, deduplicated by id. |
| B5 | Peak servers alive at once, machine-wide | 5 (if a client lets go 120 s after its last call) to 6 (if 210 s: 120 s idle + up to 60 s sweep + 30 s linger), both at 2026-12-01 ~22:34Z | #M, inferred from a model | Overlap of per-session "attached" intervals built from B1+B2 timestamps. One session attaches one server; the module never shares an attached server (`daemon/modules/lsp.ts`, `acquire`: "Reserve the first instance … that no session is attached to"). The daemon keeps no history of server starts/stops, so this is reconstructed, not read. |
| B6 | Minutes per day at k servers (120 s / 210 s model) | 0: 925/772, 1: 382/438, 2: 100/150, 3: 29/69, 4: 3/5, 5: 1/3, 6: 0/2 | #M, inferred | Same reconstruction. |
| B7 | Peak servers on one project (folder) | 2 | #M, inferred | Same reconstruction, grouped by the session's folder. The pile-up is across worktrees, not inside one. |
| B8 | Memory of one TypeScript server (cc-workflows-plugin) | 1.93 GB RSS for the main `tsserver` plus 0.17 GB for its two helpers, 3.5 min after start | #M | `ps -axo pid,ppid,rss,etime,command` at 04:47Z: pids 76022/76029/76030. Earlier peaks of 2.2 GB and 3.46 GB are from the CoS (W984), not re-measured. |
| B9 | Machine memory | 24 GiB; 17.7–18.9 GB used with 5.6 GB swap at 2026-12-01 23:01Z | #M | `sysctl -n hw.memsize` = 25769803776; `~/.omp/logs/cpu-snapshot.jsonl` 23:01:42Z/23:01:53Z rows. |
| B10 | Idle stop fires | Yes, at least once: the server started ~04:44Z (pid 76022) was gone by 04:52Z | #OBS | `ps` at 04:47Z showed it; `ps -p 76022` at 04:52Z returned nothing; the daemon's unit table then held only another worktree's server. One sample; it does not explain W984. |
| B11 | Daemon records server stops | No: the daemon log (`~/.omp/logs/omp.2026-12-01.50184.log`) holds only "omp daemon listening"; `~/.omp/run/daemon/daemon.db` holds live units only | #OBS | `grep -o '"message":"[^"]*"'` on that log; `sqlite3 … "select kind,count(*) from units group by kind"`. |
| B12 | Limit on servers today | None machine-wide. The daemon core has a per-(kind, folder) cap that only evicts idle, unleased units and is unset for `lsp` (`daemon/units.ts` `#enforceCap`). | #OBS | Code read. |

**Count reconciliation (CoS asked).** Same window, same files: 606 `lsp` calls, not 755, and every call id appears once. The 120 s timeouts are real but come from the `write` tool's diagnostics wait, not from `lsp` calls: 8 unique in the window (23 raw hits across all time, including copies quoted in other sessions' text). The CoS helper's 755/28 likely counted records other than unique `lsp` tool calls (for example result or quoted lines); its script was not available to diff, so that cause is inferred.

Re-checked from the CoS's facts: LSP is on by default (`lsp.enabled` default true, `lsp/settings.ts`; `~/.omp/agent/config.yml` has no `lsp` key); `~/.omp/agent/lsp.yml` sets `idleTimeoutMs: 120000`; daemon linger is 30 s (`SERVER_LINGER_MS`); servers start on an `lsp` call or a code `write` (and at session start only when `lsp.lazy` is off; default on). Not re-checked: W984's 2.2 GB × 3 snapshot and the 3.46 GB figure.

## Ideal

- Coding agents keep using code lookup.
- At most N language servers run on the machine at once, whatever the folders.
- A lookup that finds all N in use waits its turn, gets its answer when a slot frees, and the wait is in the log with how long it took.
- A server held by an idle session does not block a waiting call.

## Designs considered (design it twice)

Sources: `codebase-design/SKILL.md` and `codebase-design/DESIGN-IT-TWICE.md` in cc-workflows-plugin `.agents/skills/`. Sketched in this note rather than by parallel sub-agents, because the machine is short on memory.

1. **Admission queue inside the daemon's `lsp` module (chosen).** `acquire` already picks or reserves every server slot; it is the one choke point all sessions pass through. Add a machine-wide count of live servers plus pending reservations; when a new server would exceed N, free a slot (stop a lingering server, or detach the longest-idle attached session) or wait FIFO. Depth: high (one call, no new interface for callers). Locality: one module plus a few lines in the connector. Seam: the existing `acquire` call.
2. **Cross-process semaphore in the client (file lock per slot).** Every omp process takes a slot lock before starting a server. Shallow: each process must know about every other's idle state to free slots; duplicates what the daemon already tracks; breaks when a process dies holding a lock. Rejected.
3. **Share one server across sessions of the same folder, plus a core cap.** Lets two sessions use one server. Measured per-folder peak is 2 (B7), while the machine peak (5–6) comes from different worktrees, so sharing alone would cut little. Changing document-version ownership between sessions is also risky. Rejected for now.

## Delta

**DELTA-HYPOTHESIS #H:** If the daemon's `acquire` admits at most N servers machine-wide, frees a slot from a lingering server or the longest-idle attached session before making a call wait, and logs every wait, then no more than N language servers run at once and a lookup that finds no slot waits instead of starting a server, which we expect to move:
- **memory:** peak language-server memory from 5–6 × ~2 GB (B5, B8) to at most N × ~2 GB;
- **wall time:** lookup p50 unchanged (0.32 s, B3); extra wait only in the minutes now spent above N (B6), plus 6–8 s reload when a detached session comes back;
- **wasted calls:** queue-expired calls stay at or near today's timeout count (1/day, B4).

Falsify by: a test daemon with N=2 and three concurrent `acquire`s from three connections: if three servers start, or the third never gets a server after the first lets go, the hypothesis is wrong. In use: if the daemon log shows queue waits that expire on more than 1% of `lsp` calls over a day, N is too low or detaching does not free slots fast enough.

### Behavior

- **Limit N and how it is set.** New top-level key `maxServers` in `lsp.yml` (next to `idleTimeoutMs`), sent with each `acquire`. Unset, zero or negative means no limit (today's behavior). The USER picks the value (decision card).
- **What counts.** Every live `lsp` unit that is not stopping, plus every reservation for an instance that has no unit yet. Counted across all folders.
- **When the limit is hit, in order:**
  1. reuse an available server of the same identity (unchanged);
  2. stop the least recently used lingering server (no session attached);
  3. detach the longest-idle attached session (no request in flight, no message to or from it for at least 30 s, so a session waiting on pushed diagnostics is not idle); if its server matches the caller's identity, hand it over without a restart, otherwise stop it. The detached client sees its server go away and reconnects through the queue on its next call;
  4. otherwise wait, first come first served.
- **What a waiting call sees.** Extra latency of at most 15 s (the daemon's fixed queue wait; the client does not send its own budget, so a call with a shorter timeout gives up on its own first). The wait starts when the request arrives and covers the folder lookup, so a stalled lookup fails within it too. If no slot frees in time, the call fails with a named error, `LspServerQueueTimeoutError`: "All N language servers are in use; waited X s. Try again later." It never falls back to a process-local server (that would bypass the limit).
- **Log lines** (daemon, via `logger`), the start and wait lines naming the asking session (`session`, `pid`, `connectionId` from the daemon client; requested by the CI judge, since every server's process parent is the shared daemon), the freed and stopped lines naming only the server: `LSP server queue wait` with `{label, cwd, session, pid, connectionId, waitedMs, live, limit, outcome: granted|expired|cancelled}`; `LSP server freed for queue` with `{label, cwd, how: stopped-lingering|detached-idle-session, detachedSession}`; `LSP server started` with `{label, cwd, session, pid, connectionId, serverPid}`; and, for W984, `LSP server stopped` with `{label, cwd, serverPid, reason, livedMs}` on every server exit.

### Choosing N (estimate from B6, before idle detaching)

| N | Minutes/day demand would exceed N (120 s / 210 s model) | Servers kept off at the measured peak (≈2.1 GB each, B8) |
|---|---|---|
| 2 | 33 / 79 | 3–4 (≈6–8 GB) |
| 3 | 4 / 10 | 2–3 (≈4–6 GB) |
| 4 | 1 / 5 | 1–2 (≈2–4 GB) |

These are upper bounds on waiting: idle detaching frees most slots without a wait. The value is on USER ask A1 (recommended 3); the code ships with no default limit.

### W984 (idle servers stay alive)

Not the same code path. Idle release is the client's idle sweep (`lsp/client.ts` `checkIdleClients`) plus the daemon's 30 s linger; one live sample shows it firing (B10). The queue bounds W984's damage (at most N servers, and idle ones are freed when someone waits), and the new stop log line gives W984 the stop history it lacks today (B11). The root cause of W984, if one exists, stays with W984.

## Milestones

1. Design note (this file) and N decided.
2. Failing tests in `test/daemon/lsp-module.test.ts`: limit holds under concurrent acquires; a waiter gets its server when a slot frees; the wait is logged; an idle session is detached for a waiter; queue expiry raises the named error.
3. Code in the module and connector, `docs/lsp-config.md` and changelog.
4. Review on the exact head, then full checks (with a GO from the CI judge).
5. Pull request against `wesley/dev`, merge packet to the CoS.
