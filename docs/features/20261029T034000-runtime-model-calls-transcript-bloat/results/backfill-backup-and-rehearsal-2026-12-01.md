# Backfill: off-machine copies and failure rehearsal (2026-12-01)

Work item W1046. Converts old model-call logs in session folders to the compact form (`omp gc --model-calls --apply`), but only after a verified copy of each log sits on the Mac mini.

## Timing batch (05:09–05:10Z)

- 50 logs from 23 idle sessions: 1.83 GB became 80 MB. Converted 50 of 50, with 0 mismatches.
- Wall time 47 s. Peak memory (resident) 1.04 GB, inside `omp gc`. Memory pressure stayed at 1.
- **Rule broken (my bug):** only 23 of the 50 logs had a copy on the mini before conversion. Two `ssh` calls without `-n` inside a `while read` loop read the loop's input, so each session's file list was cut short. The other 27 were converted with no copy.
- **Remedy (05:14Z, CI judge GO):** each of the 27 was rebuilt from its compact form, compressed and copied to the mini. Wall time 24 s, peak memory 161 MB, 37.4 MB sent. On the mini, 50 of 50 files pass `shasum -c` against the manifest. Each of the 50 batch logs has a manifest row.
- The 27 are marked `copied-after-convert` in the manifest. Their copy holds the **rebuilt bytes, not the original bytes**. The 23 copied before conversion rebuild byte for byte: their SHA-256 matches the original's.

Evidence: `~/w1046-backfill/` (manifest.tsv, batch.log, remedy.log, gc.json, rebuild.txt).

## What omp's own check compares

In `packages/coding-agent/src/session/model-call-backfill.ts`, before anything replaces the original:

1. The new log and pieces are written to a scratch folder.
2. `const mismatchRow = await firstMismatch(logFile, scratchLog);` (line 291) rebuilds every row of the scratch log from the scratch pieces. It compares each row, in order, with the matching row of the original, and checks that both end on the same row. Any difference keeps the original (`return keepOriginals("mismatch")`, line 303).
3. Under the log's write lock, it re-hashes the original and checks it against the bytes the rewrite was built from: `(await hashPrefix(logFile, logSize)) === logHasher.digest("hex")` (line 324). Only then do the renames run (lines 328–329).

What it does not cover:

- It compares decoded text rows, not one checksum over the whole file. Two kinds of row could decode the same yet differ in bytes: rows with invalid UTF-8, and rows that start with a byte-order mark. Neither kind is ever encoded (lines 254–263); both are copied verbatim. In practice, then, the check is byte-equivalent.
- The final trailing newline is checked separately (`sameTail`, line 296).
- It keeps no copy of the original once the rename succeeds. That is why the off-machine copy exists.

So the 27 had the same in-process check as the 23. The only difference is that the 23 also have an independent end-to-end proof: rebuilt SHA-256 equals the original SHA-256.

## The wrapper

`scripts/back-up-then-convert-model-call-logs.sh`:

- Copies and verifies every model-call file of a session on the remote: compress, decode-check, upload under a temporary name of its own (`.part.<uuid>`, so two runs never share one), check the remote SHA-256, rename. Remote names are content-addressed (`<rel>.<sha256>.zst`), so a rerun never overwrites an earlier copy.
- Stages the session for `omp gc` only when every file has a verified manifest row.
- Skips the whole session on any failed step and lists it in `skipped.tsv`.
- No `ssh` call can read a loop's input: each call reads stdin from a file or from `/dev/null`, and the loops read from file descriptors 3 and 4.
- `find` writes to a file and its exit status is checked, so a partial listing is never trusted.
- Refuses to start unless staging and the sessions root share a filesystem, so staging is always a rename.
- **Pre-gc guards:** before every gc, each staged log and pieces file is re-listed and re-hashed. Any file whose current bytes lack a manifest row is backed up first; if that fails, the run stops with exit 3. Then each log's rows are hashed through omp's own reader (`scripts/hash-model-call-rows.ts`), and its bytes hashed again: they must still have a manifest row, or the run stops before anything is converted.
- **Count check after every gc:** (a) logs whose bytes changed in this gc must equal gc's `converted`; (b) every log changed since its first staging must have a verified copy of its bytes from before, and the same row hash. `pending.tsv` keeps both from before the first gc across interruptions (written as `.part` then renamed). A mismatch exits 3 and writes `STOP: count check failed …` as the first line of `report.txt`. A nonzero gc exit also stops, with gc's stderr saved.
- **Late writer:** rows a writer appends after the pre-gc hash change the row hash, so the run stops. Conversion stays lossless, so those rows are still readable.
- **Order and crash safety:** each session's transcript is staged before its folder, and moves back go folders first, so an interruption never splits a session. `verdict.txt` is written before any move back. A rerun that finds `verdict.txt` only finishes the move back and acts on it; it never runs gc again. A rerun that finds pending sessions with no verdict and an empty stage stops. Moves use a no-replace rename, so a move never overwrites a file. gc's own scratch folders are left out of the counts.
- **A STOP stays:** after a STOP from the count check, `verdict.txt` and `pending.tsv` are kept and every rerun stops again with the same single STOP line, until a person checks the logs named in `run.log` and deletes both files. Only one complete, newline-ended pass line in the exact format counts as a pass; an empty or cut-off `verdict.txt` is a STOP. `verdict.txt` and `report.txt` are written as `.part` beside the real file and then renamed, so a crash never leaves half a file; the verdict and pending files are deleted only after the pass is safely in `report.txt`. A STOP before gc ("nothing converted") is not sticky: nothing was converted, so a rerun simply retries.
- **One run at a time:** the wrapper takes an exclusive lock on `<work-dir>/run.lock` through its own open file (descriptor 9) and keeps it for its whole run; a second run, or a lock file that cannot be opened, exits 1. The OS frees the lock when the run and any child still holding that descriptor have exited (an ssh control master can hold it up to its 60 s idle limit).
- **Known gap, accepted:** a writer that adds only a bare newline to a log whose last row lacks one is not caught (omp can do this when it ends an unterminated log before its next row). The rows are unchanged, so nothing is lost: the converted bytes are the remote copy plus that newline.

**Resume:** rerun with the same arguments.

- Staged sessions go through the pre-gc guard, then gc, then the count check, then move back.
- Files whose manifest row has the same SHA-256 are not sent again.
- An interrupted gc can leave a new pieces file beside an unswapped log; the guard backs it up before the retry.
- `omp gc` itself is idempotent: an already-converted log comes back `unchanged`.

## Review

A fresh reviewer read v1 and returned "fix first" with six findings: remote name reuse could overwrite a copy; resume ran gc before checking rows; an interrupted gc could leave pieces without a row; the count on resume covered only one gc; an unchecked `find`; cross-filesystem staging. v2 fixed all six.

A second fresh review of v2 returned "fix first" with eight more: a late writer's bytes could be converted with no copy; an interruption could split a session; a crash after move back could lose the result; `pending.tsv` was not written atomically; gc scratch folders were counted; a nonzero gc exit was not a stop; case e asserted too little; a relative `--work-dir` broke, and a production switch to disable the guard existed. v3 fixed all of them (the switch is gone; case e edits a scratch copy) and added cases f, g and h.

A third fresh review of v3 returned "fix first" with five more: a STOP could vanish if a run was interrupted after clearing it; overlapping runs shared one remote temporary file; a rerun after an interrupted move back could run gc again over a saved STOP; the rebuild check could falsely stop on a log with no final newline or with rows already converted; case b could miss a session stranded in staging. v4 fixes all five (sticky STOP, unique temporary names, no gc when a verdict exists, row hashes compared before and after instead of rebuilt bytes, stronger case b) and adds cases i and j.

A fourth fresh review of v4 returned "fix first" with four more: a cut-off `verdict.txt` (moved from a temporary folder that may sit on another disk) would be read as a pass; two runs on one work dir could overwrite each other's verdict; a STOP before gc is not sticky; and a bare-newline append keeps the row hash. v5 writes `verdict.txt` and `report.txt` beside their destination and rejects an unrecognized verdict (case m), takes a work-dir lock (case l), and documents the last two: a pre-gc STOP converted nothing, so a retry is safe, and a bare newline changes no rows. It also adds case k, the first that exercises the pre-gc byte recheck.

A fifth fresh review of v5 returned "incorrect" with two blockers and three should-fixes: a pass line cut off after its prefix still passed; an inherited environment variable let a nested run skip the lock; the lock lived in a `lockf` parent that could die before its child; the pass was appended to `report.txt` without a check before the recovery files were deleted; and a lock file that could not be opened gave exit 73. v6 accepts only a complete pass line, holds the lock on the wrapper's own file descriptor (no variable, no parent), writes the pass through `.part` and keeps the recovery files if that fails, and maps lock errors to exit 1. Cases l and m were made stricter.

A sixth fresh review of v6 found no blockers and one should-fix: if the old `report.txt` could not be read, the rewrite still succeeded and could replace an earlier STOP with a pass. v6 stops on that read failure (exit 1, recovery files kept), in both the pass and the STOP rewrite; a shell probe with an unreadable report confirmed the old STOP stays.

A seventh fresh review of that commit (4a013ac) returned FAIL with five blockers and one should-fix. v7 fixes all six, and the rehearsal below ran on v7:

- **Scratch-named folders:** the wrapper skipped every `.model-calls-backfill-*` folder, but gc skips only those holding its owner marker, so gc could convert a nested session's log the wrapper never backed up. The wrapper now skips exactly what gc skips (case n).
- **Lost gc failure:** a crash after a failed gc but before `verdict.txt` let the rerun's gc overwrite the failure and pass. The first nonzero gc exit now goes to `gc-failed.txt` right away and every later verdict reads it (case o).
- **Recreated folder:** a live omp process can recreate a staged session's folder; the move back then failed on every rerun before the saved verdict reached the report. Now the colliding item and its session's transcript stay staged, `collisions.tsv` lists them, and the run stops with the count check in the STOP line. Every rerun stops again until a person merges by hand and empties staging; then the saved verdict is acted on (case p).
- **Dot-prefixed workspaces:** the move back missed them, and the run could pass with a session left in staging. It now includes them and fails if anything is still staged. gc does not scan these folders, so their logs come back unconverted (case q).
- **Report not written:** if a STOP could not rewrite `report.txt` (a full disk), an earlier pass could still head it. v7 moved the old report to `report.txt.stale`; the eighth review showed that move was not checked (see below).
- **Tabs in paths (should-fix):** a tab split a record in the tab-separated files. A session with a tab or newline in any path is now skipped untouched (case s).

An eighth fresh review of v7 (2bc397c) found three more blockers before a daemon restart cut it off; v8 fixes all three:

- **gc exit never recorded:** a run killed after gc exited nonzero but before `gc-failed.txt` was written still lost the failure. A `gc-running` marker is now written before gc and cleared only after its exit is recorded; a rerun that finds it records the earlier gc as failed with status `unknown`, a sticky STOP (case t).
- **Unchecked list writes:** a failed write while listing the staged files (a full disk) handed the backup guard a short list, while gc still converted the files left off it. Every list a pre-gc guard reads now checks each write and its entry count, and stops before gc on any failure (case u).
- **Unchecked report move:** with an unwritable work dir the `.stale` move failed silently, yet stderr claimed it had happened. Now every step (one run can hold two: the staged leftovers, then the new list) first renames the old report to `report.txt.prev` and stops with exit 1 if it cannot. So any `report.txt` present was written by this run. A STOP that cannot be written goes to stderr saying no report from this step exists (cases r, v, w).

Why six earlier rounds missed these: each brief asked the reviewer to verify the previous fixes on the diff. None asked it to compare the wrapper's skip rules with gc's code, to kill the run between every two writes, or to make the work dir full or unwritable.

## Rehearsal (`scripts/rehearse-back-up-failures.sh`)

The final rehearsal (v8) copied two small idle sessions (64 KB each) into `/tmp/w1046-rehearsal` and ran 23 cases, 103 checks: all passed. Wall time was 50 s and peak memory 189 MB; memory pressure stayed at 1. The real sessions were untouched (SHA-256 checked before and after). The row-hash script imports omp's reader by relative path, so the rehearsal runs from the repo's `scripts` folder or a copy at the same depth whose `packages` links to the repo's.

| Case | How it was caused | Result |
| --- | --- | --- |
| a. copy fails | remote folder `/var/empty/not-writable`; the mini replied "Operation not permitted" | both logs not converted, both in skipped.tsv, exit 0 |
| b. remote checksum differs | an ssh shim adds one byte to each upload | both not converted, both in skipped.tsv ("checksum on macmini differs"), no manifest rows; exit 0 and both sessions still at their original paths (none stranded in staging) |
| c. mini unreachable part-way | the shim switches to `unreachable.invalid` after 4 ssh calls, that is after log 2 was uploaded and before its checksum | log 1 converted with a copy; log 2 not converted, in skipped.tsv ("checksum on macmini could not be read"); count check passed 1 = 1 |
| d. staged log with no copy | a session left in staging with no manifest row (as after an older or interrupted run) | guard backed it up before gc; manifest row for the original bytes; converted; count check passed twice; exit 0 |
| e. converted with no copy | as d, run with a scratch copy of the wrapper whose two pre-gc guards are cut out by `sed` (the real wrapper has no switch); then the real wrapper rerun | exit 3; first report line is exactly `STOP: count check failed: 1 logs converted, 0 with a verified copy, 0 with different rows; this gc changed 1 and reported 1`; session 1 really converted; session 2 untouched. Rerun: exit 3 again, the same single STOP line, no second gc |
| f. killed after move back | a scratch copy of the wrapper exits 9 right after the move back; the sessions are aged and the wrapper rerun | killed run left `verdict.txt`; rerun exit 0, recorded the killed run's count check (2 = 2), cleared pending and verdict; the rerun's copy of each converted log sits beside the original's on the remote (two names) |
| g. old gc scratch folder | a leftover gc scratch folder planted in a session | not counted; count check passed 2 = 2; gc swept it; exit 0 |
| h. pieces beside an unswapped log | a pieces file made by a side gc placed beside the staged, unconverted log | guard backed up the stray pieces bytes (manifest row); log converted; exit 0 |
| i. late writer | a scratch copy appends a row to log 1 after the pre-gc hash, just before gc | exit 3; first line `STOP: count check failed: 2 logs converted, 2 with a verified copy, 1 with different rows; …`; run.log names the log |
| j. gc fails, then killed during the move back | a scratch copy makes gc exit 1 after converting, then exits 9 after the first item moves back; the real wrapper rerun | killed run left a STOP in `verdict.txt` and files in staging. Rerun: exit 3, first line `STOP: gc exited 1`, no second gc, everything moved back |
| k. log changes before the row hash | a scratch copy appends a row to log 1 after its copy is checked, just before the row hash | exit 3, first line `STOP: staged log … changed after its copy was checked; nothing converted`; gc never ran, no pieces file. Rerun: backed up the new bytes, count check passed 2 = 2, exit 0 |
| l. another run holds the lock | a background `lockf` holds `run.lock`; then `run.lock` is replaced by a folder | exit 1 ("another run holds"); nothing staged or converted. Unopenable lock file: exit 1 ("cannot open") |
| m. cut-off verdict | `verdict.txt` holds `count check passed: 2 logs converted` with no newline | exit 3, first line `STOP: verdict.txt holds no recognized result …`; nothing converted; `verdict.txt` kept |
| n. unmarked scratch-named folder | a nested transcript and its log placed in `.model-calls-backfill-unmarked/` (no owner marker) inside session 1 | the nested log got a verified copy; gc converted it; count check passed 3 = 3; exit 0 |
| o. gc fails, killed before the verdict | a scratch copy makes gc exit 1, then exits 9 right after recording it; the real wrapper rerun | killed run left `gc-failed.txt` and no verdict. Rerun: its own gc succeeded, yet exit 3 with `STOP: gc exited 1`; both sessions moved back |
| p. folder recreated while staged | a scratch copy recreates session 1's folder just before gc | exit 3, `STOP: 2 staged items not moved back … Count check: count check passed: 2 logs converted …`; session 2 back; session 1's folder and transcript kept staged. Rerun: exit 3 again, no second gc. After the hand merge (removing the empty folder): exit 0, session 1 back and converted, pass published |
| q. dot-prefixed workspace | both sessions moved into `.dot<workspace>/` | exit 0, count check passed 0 = 0 (gc does not scan these folders); both back, staging empty |
| r. report cannot be rewritten | as m, with an earlier pass in `report.txt` and `report.txt.part` made a folder | exit 3; no `report.txt`; the earlier pass in `report.txt.prev`; STOP on stderr says no report from this step exists; `verdict.txt` kept |
| s. tab in a log path | a log copy at `<session 1>/a<TAB>b/model-calls.ndjson` | session 1 skipped untouched ("a file path has a tab or newline"); session 2 converted; count check passed 1 = 1; exit 0 |
| t. gc fails, killed before its exit is recorded | a scratch copy makes gc exit 1 and exits 9 on the next line; the real wrapper rerun | killed run left `gc-running` and no `gc-failed.txt`. Rerun: its own gc succeeded, yet exit 3 with `STOP: gc exited unknown`; both sessions moved back |
| u. staged-file list write fails | a scratch copy fails the write of the 2nd staged entry | exit 3, STOP "nothing converted", gc never ran, no pieces file anywhere, both logs staged with unchanged bytes. Rerun: exit 0, both converted and back |
| v. old report cannot be retired | `report.txt.prev` made a folder, an earlier pass in `report.txt` | exit 1 ("could not retire"); nothing staged, no pieces file; `report.txt` byte-identical |
| w. two steps, the second cannot report | session 1 left in staging, session 2 on the new list; a scratch copy makes `report.txt.part` a folder and gc fail after the first step | exit 3; no `report.txt`; gc ran twice; the first step's pass in `report.txt.prev`; STOP on stderr |

Bugs found by the rehearsals and fixed before the final runs:

- The ssh ControlPath under `$TMPDIR` was longer than 104 bytes. Every copy failed; safely, but for the wrong reason.
- A `[ -f ] && cat` inside the STOP block suppressed `report.txt`.
- The rehearsal itself had two bugs in case f: the moved-back sessions were too fresh for the rerun to take them, and `dirname` read a session path starting with `--` as an option.
- The v5 rehearsal first ran from `/tmp/w1046-draft`, where the row-hash script's relative import of omp's reader did not resolve: every row hash failed, and the wrapper stopped safely with "could not hash the staged logs' rows; nothing converted".

## Full run: scope, space and restore (measured 2026-12-02 06:50Z)

**Scope correction.** My earlier "428 logs, 48.9 GB" was wrong. The frozen list (`~/w1046-full/chunks/000.txt`–`026.txt`, 27 files) names 428 *sessions*; 48.9 GB was only their root logs. With subagent logs they hold **1,564 logs, 86.6 GB** (measured by `stat` over every `model-calls.ndjson` under those sessions). The earlier "about 88 GB" (451 sessions, 1,614 logs, 88.5 GB) was the same filter a few hours earlier.

| Step | Logs | GB | Source |
|---|---|---|---|
| Every model-call log under the sessions folder now | 5,356 | 246.6 | measured; the dry run's 5,266 / 247.7 GB is the same set earlier |
| Already converted (a pieces file beside the log) | 125 | 3.6 | measured |
| Excluded: session of a Paseo agent that is not archived, on the restore (hydration) list, or in a workspace of either; or changed in the last 24 h | 3,667 | 156.4 | remainder (246.6 − 3.6 − 86.6); at list time by root session: 187 by id, 365 by workspace, 20 recent, 33 converted |
| **Eligible, frozen in the chunk files** | **1,564** | **86.6** | measured |

The 156.4 GB of excluded logs stay unconverted after this run: they belong to live or restorable agents, which the USER may resume.

**After the run (estimate):** the 12-log real run shrank its logs to about 4 % (1,555 MB → 63 MB, measured), so 86.6 GB → about 3–5 GB. **Remote need:** compressed copies were 3.0 % of the original bytes on the 50-log batch (1,845.6 MB → 56.3 MB, measured from the manifest), so about 2.6 GB; the Mac mini has 126 GB free (measured, `df`). At the measured 39 MB/s the run takes about 37 min; with chunk gates and pauses, 40–90 min (estimate).

**Restore test:** each of the 23 logs copied before conversion was read back from the Mac mini, decompressed and hashed: 23 of 23 equal the pre-conversion SHA-256 (06:52Z). The 27 `copied-after-convert` copies hold rebuilt bytes and have no original to compare against.

**Live sessions now:** of the 428 listed sessions, 0 changed in the last 24 h and 0 already have a pieces file (measured 06:51Z). gc itself re-checks every log under each session's lease and quiet cutoff; with `--only-sessions` any skip of a listed log is an error.

**The 12-log real conversion's originals** (`~/w1046-real/backup`, 1.5 GB) are not on the Mac mini (searched by session id). Copying them is a compress-and-upload of 12 files, about 47 MB after compression (estimate at 3 %).

## Run plan at e850d73 (replaces the staging wrapper above, 2026-12-02 08:00Z)

The bash staging wrapper is superseded by `omp gc --model-calls --apply --only-sessions <list> --keep-originals <dir>` (design: `design/keep-originals-inside-gc-2026-12-02.md`). gc hard-links each original log and pieces file into the keep folder under the write lock, before the swap, named `<path>@<dev>-<ino>` per generation. Then `scripts/send-kept-originals-off-site.sh` copies them to a new run folder on the Mac mini, checks every SHA-256 there, and deletes a local kept file only if it still has one link and the same hash.

- **Space:** the kept links hold the old bytes, so no disk is freed until the off-site send deletes them. Local free 394 GB, Mac mini free 126 GB (measured `df`, 08:00Z). Originals go uncompressed: about 86.6 GB on the Mac mini, leaving about 39 GB (estimate). Send per chunk to keep the peak low.
- **Reruns:** wait 10 minutes after a chunk before rerunning it; a sooner rerun reports every just-converted log as "skipped (written recently)" and exits 1 (eleventh review, P3, no data risk).
- **Review:** eleventh review at e850d73 PASS; all nine tenth-round findings re-run with the real command and script (agent ReviewKeepOriginalsFa650f1). Tests 116 pass, 2 skip; typecheck, lint, format clean.

### Restore from the Mac mini

Kept originals live on the Mac mini under `/Users/sf_daddy/w1046-kept/<run folder>/`, one run folder per send (the script prints it: `done: … on macmini:<run folder>`). To restore:

1. Copy the run folder (or one file) back: `/usr/bin/rsync -a "macmini:<run folder>/<path>" <target>`; `-a` keeps the modification time, so gc's 10-minute idle gate treats the file as old.
2. Check it: `shasum -a 256 <file>` must equal the hash the send verified (or a pre-conversion checksum when one exists).
3. Put it in place with the session idle: replace that log's converted `model-calls.ndjson` and `model-calls.pieces` with the restored log (and its kept pieces file, if there was one), using the same names without the `@<dev>-<ino>` suffix gc adds. A log with no kept pieces file had none before: delete the converted pieces file.

### Stage 1: restore proof (2026-12-02 12:01–12:04Z, judge GO, nice 10, all measured)

- Send: `send-kept-originals-off-site.sh ~/w1046-real/backup macmini /Users/sf_daddy/w1046-kept` → `done: 182 files, 1593476086 bytes on macmini:/Users/sf_daddy/w1046-kept/20261202T120107Z-14180`, exit 0, 99 s (about 16 MB/s). The local backup folder is now empty, as designed.
- Restore: `rsync -a` of that run folder into a fresh `/tmp` folder, then `shasum -a 256 -c ~/w1046-real/checksums-before.txt`: 12 of 12 logs OK, transcript OK, exit 0 (88 s).
- omp reads it: restored session placed in a scratch agent folder; `omp gc --model-calls --agent-dir <scratch> --json` (dry run) → `logs 12, wouldConvert 12, mismatches 0, bytesBefore 1555149059, bytesAfter 63114835, errors []`, exit 0, 12.9 s, 0.90 GB peak; the same figures as the 2026-12-01 real run.
- Memory pressure 1 throughout. Local free 393 → 394 GB; Mac mini free 126 → 125 GB (`df -g /`). Scratch folders deleted.

### Stage 2: chunk 1 of 27 (2026-12-02 12:05–12:10Z, judge GO, nice 10, all measured)

- Convert: `omp gc --model-calls --apply --only-sessions ~/w1046-full/chunks/000.txt --keep-originals ~/w1046-keep-chunk000 --json` → 121 sessions, 183 logs, `converted 183, kept 183, mismatches 0, errors []`, 3,104,857,123 → 142,054,061 bytes (4.6 %), exit 0. 32.6 s wall, 28.5 s user + 5.5 s sys, 0.97 GB peak: per GB about 10.5 s wall, 11 s CPU.
- Send: `done: 183 files, 3104857123 bytes on macmini:/Users/sf_daddy/w1046-kept/20261202T120622Z-56508`, exit 0, 187 s (about 60 s per GB).
- Restore: the smallest log (87,736 bytes) and the largest log of the chunk copied back from the Mac mini: both SHA-256 equal to the hashes taken before conversion.
- omp reads it: the restored small log with its transcript in a scratch agent folder, `omp gc --model-calls --agent-dir <scratch> --json` → `logs 1, wouldConvert 1, mismatches 0, errors []`, exit 0.
- Free disk (`df -g /`): local 394 → 397 GB; Mac mini 125 → 122 GB. Memory pressure 1 throughout.

### Stage 3: chunks 2–27 (2026-12-02 12:11–13:54Z, judge GO, nice 10, all measured)

One chunk at a time, each doing the same three steps as Stage 2: convert with `--keep-originals`, send the kept originals to the Mac mini, then copy the smallest kept log back and compare SHA-256. Logs: `~/w1046-full/stage3.log`, one JSON report per chunk at `~/w1046-full/stage3-NNN.json`.

- Convert: 26 chunks, 1,381 logs, `mismatches 0`, `errors 0`, every exit 0; 83,506,174,621 → 3,474,344,542 bytes (4.2 %). Each chunk converted in 20–48 s.
- Send: 26 of 26 exit 0, 107–304 s per chunk. 26 of 26 sample restores matched their SHA-256. No keep folder is left on this Mac.
- Stops and holds, in order:
  - The first hold check matched any command line containing `tsc` or `ci-local`, so it held on a TypeScript language server and on a `gh pr create` title. I narrowed it to the program being run and restarted at chunk 2.
  - 12:21Z: memory pressure 2 before chunk 3, which is the judge's stop rule. The pressure came from other work, a 4 GB TypeScript server in another worktree. The judge gave GO with automatic pause and resume, and pressure stayed at 1 from then on.
  - The runner exited after chunk 6 had finished, on a bug in its progress line (start time unset). Fixed, then resumed at chunk 7.
  - Two gc holds for real typechecks, about 1 min each.
  - The judge added a rule: stop before a chunk if the Mac mini's free space minus that chunk's original bytes would fall under 30 GB. The runner stopped cleanly after chunk 19, I added the check, and it resumed at 20. Each chunk then logged its projection; the lowest was 42 GB.
- Free disk (`df -g /`): local 397 → 464 GB; Mac mini 122 → 42 GB, with 85 GB in `~/w1046-kept`. The local gain is smaller than the 80 GB freed because other work kept writing.
- Wall time 103 min, including the stops.

**Full run totals (Stages 2 and 3):** 27 chunks, 1,564 logs (the whole frozen list), 86.61 → 3.62 GB, 0 mismatches, 0 errors, 27 of 27 restore samples equal. The originals sit uncompressed on the Mac mini, not compressed as the "After the run" estimate above assumed. The 156.4 GB of excluded logs (live or restorable agents, or recently changed, per the "Full run" table) stay unconverted.
