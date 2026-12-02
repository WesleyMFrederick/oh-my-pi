# Keep the originals inside gc, not in a shell wrapper (2026-12-02)

Method: codebase-design skill (`cc-workflows-plugin/.agents/skills/codebase-design/SKILL.md`) and its `DESIGN-IT-TWICE.md`.

## Why redesign

The ninth fresh review of the back-up-then-convert wrapper (head ebf9b4c, 2026-12-02) failed with 8 findings (7 blockers). Every round since the first has found new blockers, almost all of one kind: a shell write, list read or rename whose failure bash does not stop on. Patching each site has not converged.

One blocker is structural and cannot be patched in the wrapper: staging renames the session folder, so the log's write lock (keyed on the real path of its folder, `model-call-pieces.ts` `modelCallLogLockKey`) changes key. A late writer holding the old key can append to the old inode after gc swaps the staged file; the row is lost while every count passes. The reviewer reproduced the filesystem half in `/tmp`.

## Problem frame

Invariant to enforce: **no model-call log or pieces file is replaced unless the exact bytes it replaces are kept somewhere that survives the run.**

Constraints:
- Convert only the 428 sessions on the frozen list (`~/w1046-full/chunks`), as agreed.
- Live and recently written logs are never touched (gc already skips them: session-tree leases, 24 h quiet check).
- A kill at any point loses nothing and a rerun with the same arguments finishes the job.
- Disk: 395 GB free locally (`df`, 2026-12-02); the originals are 86.6 GB.

Dependencies: the local filesystem (in-process, same disk as the sessions), omp's log write lock (in-process), the Mac mini over ssh (remote, slow, can fail).

## Design A: patch the bash wrapper again

Fix the 8 findings; add a rehearsal that makes each write fail in turn.
- Depth: shallow. ~470 lines of bash whose every line is a failure point; callers must know staging, pending, verdict, report and collision files.
- Locality: poor. The invariant is spread across ~40 writes, each needing its own check.
- Seam: outside omp, so it cannot take omp's log lock on the original path. The lock-key race stays open.

## Design B: gc keeps the originals itself (recommended)

`omp gc --model-calls --apply --keep-originals <dir> --only-sessions <list>`

- `backfillModelCallLog` gains one option, `keepOriginal(logFile, piecesFile)`, called **under the write lock, after the unchanged check, before the two renames**. If it throws, nothing is swapped and gc reports the log as an error.
- The CLI adapter hard-links the log and pieces file into `<dir>/<path under the sessions root>`. A hard link keeps the original inode, so the kept bytes are the swapped-out bytes by construction: no copy, no hash pass, no extra disk until the conversion frees space, and the lock is held only for two `link` calls. A link that exists already, or a different filesystem, is a loud error and no swap.
- `--only-sessions` limits the scan to the listed root transcripts.
- No staging, no folder renames: the writer's lock and gc's lock have the same key, so a late append either lands before the swap (gc sees the change and keeps the originals) or after it (lands in the new file).
- Off-site copy afterwards, separate and re-runnable: `rsync -a --checksum <dir>/ mini:...`, compare SHA-256 lists both sides, then delete `<dir>`. A failure there loses nothing; the local links stay.
- Depth: deep. One flag carries the invariant; the hard part lives in one place next to the only code that replaces the files.
- Locality: the invariant and its test sit in `model-call-backfill.ts`.
- Seam: `keepOriginal` has two adapters (the hard-link keeper and a test fake that throws), so it is a real seam.

## Design C: rewrite the wrapper in TypeScript

A Bun script that keeps staging but throws on every failed write and holds omp's log locks on the original paths across staging.
- Fixes the unchecked-write class (exceptions by default), but keeps staging, collisions, recovery files and a second lock protocol to get right. Medium depth, two places own the invariant.

## Comparison and choice

B removes the whole staging protocol instead of hardening it: the failure modes the last nine reviews found (staged leftovers, recreated folders, report and verdict files, list writes, lock keys) have no code left to live in. It also needs no remote in the critical path. C is the fallback if changing gc is ruled out. A is rejected: it has not converged in nine rounds and cannot close the lock race.

Falsify-by: a fresh review of the gc change, briefed to kill between every two writes and to race a writer at every step, finds a blocker in the keep-originals path; or the rehearsal shows a converted log whose original is missing or differs from the kept link.
