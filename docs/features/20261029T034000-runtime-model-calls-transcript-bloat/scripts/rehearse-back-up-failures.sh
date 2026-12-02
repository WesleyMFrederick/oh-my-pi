#!/bin/bash
# Rehearse the failures back-up-then-convert-model-call-logs.sh exists for, on copies of small idle
# sessions in a scratch folder. Cases a-c must leave the affected log NOT converted and listed as
# skipped; d proves a staged log is backed up before gc; e, i and j prove a STOP holds.
#   a  the copy to the remote fails          (remote folder is not writable)
#   b  the checksum on the remote differs    (an ssh shim adds one byte to the upload)
#   c  the remote becomes unreachable mid-run (an ssh shim switches host after 4 calls)
#   d  a session sits in staging with no copy (as after an older or interrupted run)
#   e  as d, run with a scratch copy of the wrapper whose two pre-gc guards are cut out; then a rerun
#   f  a scratch copy killed after the move back, before acting on the count check; then a rerun
#   g  an old gc scratch folder (.model-calls-backfill-*) holding a log copy, which gc sweeps
#   h  gc killed between its two renames: a new pieces file beside the unswapped log
#   i  a writer appends a row after the pre-gc hash, right before gc
#   j  gc converts and then exits nonzero, and the run is killed part-way through the move back
#   k  a staged log changes after its copy was checked, before the row hash (stop, then a rerun)
#   l  another process holds the work dir's lock; then the lock file cannot be opened
#   m  verdict.txt holds a cut-off pass line
#   n  a nested session in a folder named like gc scratch but without gc's owner marker (gc converts it)
#   o  gc exits nonzero and the run is killed before the verdict; the rerun's gc succeeds
#   p  something recreates a staged session's folder; the STOP holds until a hand merge, then passes
#   q  both sessions sit in a dot-prefixed workspace folder
#   r  as m, but report.txt holds an earlier pass and cannot be rewritten
#   s  a log path inside session 1 holds a tab (session 1 skipped untouched, session 2 converted)
#   t  gc exits nonzero and the run is killed before its exit status is recorded; the rerun's gc succeeds
#   u  writing the staged-file list fails on its 2nd entry (as on a full disk): stop before gc, then a rerun
#   v  report.txt.prev is a folder, so the earlier report.txt cannot be retired (exit 1, nothing done)
#   w  two steps in one run (a session left in staging, then the new list); the second step STOPs and
#      cannot write report.txt, so the first step's pass is only in report.txt.prev
# The wrapper needs hash-model-call-rows.ts beside it, so run this from the repo scripts folder.
#
# usage: rehearse-back-up-failures.sh <scratch-dir> <transcript> <transcript>
#   two idle root transcripts, each with exactly one model-call log and no pieces file yet.
# env REMOTE (default macmini). Remote scratch: omp-model-call-rehearsal/ (removed at the end).
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
RUN=$HERE/back-up-then-convert-model-call-logs.sh
SCRATCH=$1; T1=$2; T2=$3
REMOTE=${REMOTE:-macmini}
RROOT=omp-model-call-rehearsal
mkdir -p "$SCRATCH"
fail=0
pass() { echo "PASS $*"; }
bad() { echo "FAIL $*"; fail=1; }

# Fresh copy of both sessions under <case>/sessions/<workspace>/, mtimes kept so they stay "idle".
setup() {
	local c=$1 t ws
	rm -rf "${SCRATCH:?}/$c"
	mkdir -p "$SCRATCH/$c/work"
	: > "$SCRATCH/$c/list"
	for t in "$T1" "$T2"; do
		ws=$(basename "$(dirname "$t")")
		mkdir -p "$SCRATCH/$c/sessions/$ws"
		cp -Rp "$t" "${t%.jsonl}" "$SCRATCH/$c/sessions/$ws/"
		echo "$SCRATCH/$c/sessions/$ws/$(basename "$t")" >> "$SCRATCH/$c/list"
	done
}
log_of() { find "${1%.jsonl}" -name model-calls.ndjson | head -1; }
# converted <case> <n>: is session n's log converted now?
converted() { [ -e "$(dirname "$(log_of "$(sed -n "$2p" "$SCRATCH/$1/list")")")/model-calls.pieces" ]; }
skipped() { grep -qF "$(basename "$(sed -n "$2p" "$SCRATCH/$1/list")" .jsonl)" "$SCRATCH/$1/work/skipped.tsv"; }
# in_place <case> <n>: session n's transcript and log are at their original paths.
in_place() { local t; t=$(sed -n "$2p" "$SCRATCH/$1/list"); [ -e "$t" ] && [ -n "$(log_of "$t" 2>/dev/null)" ]; }
# patched <case> <name> <sed args...>: a scratch copy of the wrapper, HERE pointed at the real folder.
patched() { local c=$1 n=$2; shift 2; sed -e "s|^HERE=.*|HERE=$HERE|" "$@" "$RUN" > "$SCRATCH/$c/$n" && chmod +x "$SCRATCH/$c/$n"; echo "$SCRATCH/$c/$n"; }
run() {
	local c=$1; shift
	"$@" "${WRAPPER:-$RUN}" --sessions-list "$SCRATCH/$c/list" --work-dir "$SCRATCH/$c/work" \
		--sessions-root "$SCRATCH/$c/sessions" --remote "$REMOTE" --remote-root "${RR:-$RROOT/$c}" \
		> "$SCRATCH/$c/out.txt" 2>&1
	echo $?
}
# Shims: called exactly like ssh.
cat > "$SCRATCH/ssh-corrupt-upload" <<'EOF'
#!/bin/bash
case "${@: -1}" in *"cat > "*) { cat; printf x; } | exec ssh "$@" ;; *) exec ssh "$@" ;; esac
EOF
cat > "$SCRATCH/ssh-cut-after-4" <<'EOF'
#!/bin/bash
n=$(( $(cat "$SHIM_COUNT" 2>/dev/null || echo 0) + 1 )); echo $n > "$SHIM_COUNT"
[ $n -le 4 ] && exec ssh "$@"
args=(); for a in "$@"; do [ "$a" = "$SHIM_HOST" ] && a=unreachable.invalid; args+=("$a"); done
exec ssh "${args[@]}"
EOF
chmod +x "$SCRATCH/ssh-corrupt-upload" "$SCRATCH/ssh-cut-after-4"

echo "== a: copy fails"
setup a
# Point the remote root at a folder the remote user cannot create.
code=$(RR=/var/empty/not-writable run a env)
for n in 1 2; do
	converted a $n && bad "a: session $n converted" || pass "a: session $n not converted"
	skipped a $n && pass "a: session $n listed as skipped" || bad "a: session $n not in skipped.tsv"
done
grep -q "copy to $REMOTE failed" "$SCRATCH/a/work/skipped.tsv" && pass "a: reason is copy failed" || bad "a: reason missing"
[ "$code" = 0 ] && pass "a: exit 0" || bad "a: exit $code"
grep -qE "Permission denied|Operation not permitted" "$SCRATCH/a/out.txt" && pass "a: the remote refused the write" || bad "a: copy failed for another reason: $(head -1 "$SCRATCH/a/out.txt")"

echo "== b: checksum on the remote differs"
setup b
code=$(run b env BACKFILL_SSH="$SCRATCH/ssh-corrupt-upload")
for n in 1 2; do
	converted b $n && bad "b: session $n converted" || pass "b: session $n not converted"
	skipped b $n && pass "b: session $n listed as skipped" || bad "b: session $n not in skipped.tsv"
done
grep -q "checksum on $REMOTE differs" "$SCRATCH/b/work/skipped.tsv" && pass "b: reason is checksum differs" || bad "b: reason missing"
[ ! -s "$SCRATCH/b/work/manifest.tsv" ] && pass "b: no manifest rows" || bad "b: manifest has rows"
[ "$code" = 0 ] && pass "b: exit 0" || bad "b: exit $code"
in_place b 1 && in_place b 2 && pass "b: both sessions left in place (none stranded in staging)" || bad "b: a session is not at its original path"

echo "== c: remote unreachable part-way"
setup c
rm -f "$SCRATCH/c/count"
code=$(run c env BACKFILL_SSH="$SCRATCH/ssh-cut-after-4" SHIM_COUNT="$SCRATCH/c/count" SHIM_HOST="$REMOTE")
converted c 1 && pass "c: session 1 (copied before the cut) converted" || bad "c: session 1 not converted"
converted c 2 && bad "c: session 2 converted" || pass "c: session 2 not converted"
skipped c 2 && pass "c: session 2 listed as skipped" || bad "c: session 2 not in skipped.tsv"
grep -q "could not be read" "$SCRATCH/c/work/skipped.tsv" && pass "c: cut came mid-log (after upload, before checksum)" || bad "c: unexpected reason: $(cat "$SCRATCH/c/work/skipped.tsv")"
grep -q "count check passed: 1 logs converted" "$SCRATCH/c/work/report.txt" && pass "c: count check passed with 1" || bad "c: count check line missing"
[ "$code" = 0 ] && pass "c: exit 0" || bad "c: exit $code"

# Simulate an older run that staged session 1 without backing it up.
stage_first_unbacked() {
	local c=$1 first ws
	first=$(sed -n 1p "$SCRATCH/$c/list"); ws=$(basename "$(dirname "$first")")
	mkdir -p "$SCRATCH/$c/work/agent/sessions/$ws"
	mv "$first" "${first%.jsonl}" "$SCRATCH/$c/work/agent/sessions/$ws/"
}

echo "== d: a staged log with no copy is backed up before gc"
setup d
osha=$(shasum -a 256 < "$(log_of "$(sed -n 1p "$SCRATCH/d/list")")" | cut -d' ' -f1)
stage_first_unbacked d
code=$(run d env)
[ "$code" = 0 ] && pass "d: exit 0" || bad "d: exit $code"
grep -q "backing it up" "$SCRATCH/d/work/run.log" && pass "d: guard backed up the staged log before gc" || bad "d: guard did not run"
grep -qF "$(printf '\t%s\t' "$osha")" "$SCRATCH/d/work/manifest.tsv" && pass "d: manifest row for the original bytes" || bad "d: no manifest row for the original bytes"
converted d 1 && pass "d: session 1 converted (after its copy)" || bad "d: session 1 not converted"
[ "$(grep -c "count check passed: 1 logs converted, 1 with a verified copy" "$SCRATCH/d/work/report.txt")" = 2 ] && pass "d: count check passed twice, 1 = 1 (resume, then session 2)" || bad "d: $(cat "$SCRATCH/d/work/report.txt")"

echo "== e: converted with no verified copy stops the run"
setup e
stage_first_unbacked e
# A scratch copy of the wrapper with both pre-gc guards cut out; the real wrapper has no switch for them.
WRAPPER=$(patched e wrapper-without-guards.sh \
	-e '/# 1\. Every staged log/,/done 4< "\$TMP\/staged"/ s/has_copy "\$rel" "\$s" && continue/continue # guard 1 disabled for case e/' \
	-e 's/has_copy "\$rel" "\$s" || stop_report "staged log/: guard 2 disabled for case e || stop_report "staged log/')
[ "$(grep -c 'disabled for case e' "$WRAPPER")" = 2 ] && pass "e: both guards cut out of the scratch copy" || bad "e: guards not cut out of the scratch copy"
code=$(run e env)
unset WRAPPER
[ "$code" = 3 ] && pass "e: exit 3" || bad "e: exit $code"
stopline='STOP: count check failed: 1 logs converted, 0 with a verified copy, 0 with different rows; this gc changed 1 and reported 1'
[ "$(head -1 "$SCRATCH/e/work/report.txt")" = "$stopline" ] && pass "e: STOP is the first report line: 1 converted, 0 copied, gc reported 1" || bad "e: first line: $(head -1 "$SCRATCH/e/work/report.txt")"
converted e 1 && pass "e: session 1 really converted" || bad "e: session 1 not converted, so the stop proves nothing"
converted e 2 && bad "e: session 2 converted after the stop" || pass "e: session 2 not touched after the stop"
code=$(run e env)
[ "$code" = 3 ] && [ "$(head -1 "$SCRATCH/e/work/report.txt")" = "$stopline" ] && [ "$(grep -c '^STOP:' "$SCRATCH/e/work/report.txt")" = 1 ] && pass "e: rerun stops again with the same single STOP line" || bad "e: rerun exit $code; report: $(cat "$SCRATCH/e/work/report.txt")"
[ "$(grep -c 'gc start' "$SCRATCH/e/work/run.log")" = 1 ] && pass "e: rerun ran no gc" || bad "e: gc ran $(grep -c 'gc start' "$SCRATCH/e/work/run.log") times"

echo "== f: a run killed after the move back, before acting on the count check"
setup f
WRAPPER=$(patched f wrapper-killed-after-move-back.sh -e 's/^	log "moved back"$/	log "moved back"; exit 9 # killed for case f/')
[ "$(grep -c 'killed for case f' "$WRAPPER")" = 1 ] && pass "f: kill point set in the scratch copy" || bad "f: kill point not set"
code=$(run f env)
unset WRAPPER
[ "$code" = 9 ] && [ -e "$SCRATCH/f/work/verdict.txt" ] && pass "f: killed with the result recorded" || bad "f: exit $code, verdict.txt $(ls "$SCRATCH/f/work")"
# Age the moved-back sessions so the rerun takes them again and backs up their converted logs.
find "$SCRATCH/f/sessions" -exec touch -t 202611040000 {} +
code=$(run f env)
[ "$code" = 0 ] && pass "f: rerun exit 0" || bad "f: rerun exit $code"
grep -q "count check passed: 2 logs converted, 2 with a verified copy" "$SCRATCH/f/work/report.txt" && pass "f: rerun recorded the killed run's count check" || bad "f: $(cat "$SCRATCH/f/work/report.txt")"
[ ! -e "$SCRATCH/f/work/pending.tsv" ] && [ ! -e "$SCRATCH/f/work/verdict.txt" ] && pass "f: pending and verdict cleared" || bad "f: leftovers: $(ls "$SCRATCH/f/work")"
# The rerun backed up each converted log too: its path now has two copies with different names.
rel=$(sed -n 1p "$SCRATCH/f/list"); rel=$(log_of "$rel"); rel=${rel#"$SCRATCH/f/sessions/"}
n=$(ssh -n -o BatchMode=yes "$REMOTE" "ls $RROOT/f/${rel%/*} | grep -c '^model-calls.ndjson\.[0-9a-f]\{64\}\.zst\$'")
[ "$n" = 2 ] && pass "f: two versions of one log kept side by side on the remote" || bad "f: $n remote copies of $rel"

echo "== g: a scratch folder left by a killed gc is not counted as a log"
setup g
first=$(log_of "$(sed -n 1p "$SCRATCH/g/list")")
mkdir "$(dirname "$first")/.model-calls-backfill-rehearsal"
: > "$(dirname "$first")/.model-calls-backfill-rehearsal/.omp-backfill-owner"
cp "$first" "$(dirname "$first")/.model-calls-backfill-rehearsal/model-calls.ndjson"
# Old, as a killed gc leaves it: gc sweeps only old scratch, and the wrapper skips sessions changed today.
touch -t 202611040000 "$(dirname "$first")/.model-calls-backfill-rehearsal"/* "$(dirname "$first")/.model-calls-backfill-rehearsal/.omp-backfill-owner" "$(dirname "$first")/.model-calls-backfill-rehearsal" "$(dirname "$first")"
code=$(run g env)
[ "$code" = 0 ] && pass "g: exit 0" || bad "g: exit $code; $(head -1 "$SCRATCH/g/work/report.txt")"
grep -q "count check passed: 2 logs converted, 2 with a verified copy" "$SCRATCH/g/work/report.txt" && pass "g: count check passed 2 = 2" || bad "g: $(cat "$SCRATCH/g/work/report.txt")"
[ ! -e "$(dirname "$first")/.model-calls-backfill-rehearsal" ] && pass "g: gc swept the scratch folder" || bad "g: scratch folder still there (sweep not exercised)"

echo "== h: gc killed between its two renames (new pieces file beside the old log)"
setup h
first=$(sed -n 1p "$SCRATCH/h/list"); ws=$(basename "$(dirname "$first")")
# Make the pieces file a real gc would have renamed in, from a side copy of the same session.
mkdir -p "$SCRATCH/h/side/sessions/$ws"
cp -Rp "$first" "${first%.jsonl}" "$SCRATCH/h/side/sessions/$ws/"
(cd "$HOME" && omp gc --model-calls --apply --json --agent-dir "$SCRATCH/h/side" > /dev/null 2>&1)
side_pieces=$(find "$SCRATCH/h/side" -name model-calls.pieces | head -1)
osha=$(shasum -a 256 < "$(log_of "$first")" | cut -d' ' -f1)
stage_first_unbacked h
staged_log=$(find "$SCRATCH/h/work/agent/sessions" -name model-calls.ndjson | head -1)
[ -n "$side_pieces" ] && cp -p "$side_pieces" "$(dirname "$staged_log")/" && pass "h: pieces file placed beside the unswapped log" || bad "h: side gc made no pieces file"
# Old, as after a run killed long ago: gc skips logs whose folder changed recently.
touch -t 202611040000 "$(dirname "$staged_log")/model-calls.pieces" "$(dirname "$staged_log")"
psha=$(shasum -a 256 < "$side_pieces" | cut -d' ' -f1)
code=$(run h env)
[ "$code" = 0 ] && pass "h: exit 0" || bad "h: exit $code; $(head -1 "$SCRATCH/h/work/report.txt")"
grep -q "backing it up: .*model-calls.pieces" "$SCRATCH/h/work/run.log" && pass "h: guard backed up the stray pieces file before gc" || bad "h: pieces file not backed up by the guard"
grep -qF "$(printf '\t%s\t' "$psha")" "$SCRATCH/h/work/manifest.tsv" && pass "h: manifest row for the stray pieces bytes" || bad "h: no row for the stray pieces bytes"
[ "$(shasum -a 256 < "$(log_of "$first")" | cut -d' ' -f1)" != "$osha" ] && pass "h: session 1 log converted" || bad "h: session 1 log unchanged"

echo "== i: a writer appends a row after the pre-gc hash"
setup i
# The row is aged so gc still takes the log; a real late writer would also make gc skip it.
WRAPPER=$(patched i wrapper-late-writer.sh -e 's,^[[:space:]]*log "gc start"$,	f1=$STAGE/sessions/$(head -1 "$TMP/before" | cut -f1); echo "{}" >> "$f1"; touch -t 202611040000 "$f1" "${f1%/*}"; log "gc start" # late writer for case i,')
[ "$(grep -c 'late writer for case i' "$WRAPPER")" = 1 ] && pass "i: late writer set in the scratch copy" || bad "i: late writer not set"
code=$(run i env)
unset WRAPPER
[ "$code" = 3 ] && pass "i: exit 3" || bad "i: exit $code"
[ "$(head -1 "$SCRATCH/i/work/report.txt")" = 'STOP: count check failed: 2 logs converted, 2 with a verified copy, 1 with different rows; this gc changed 2 and reported 2' ] && pass "i: STOP names the log whose rows differ" || bad "i: first line: $(head -1 "$SCRATCH/i/work/report.txt")"
grep -q "rows differ after gc" "$SCRATCH/i/work/run.log" && pass "i: run.log names the log" || bad "i: no rows-differ line in run.log"

echo "== j: gc exits nonzero, then the run is killed part-way through the move back"
setup j
WRAPPER=$(patched j wrapper-gc-fails-killed.sh \
	-e 's,2> "$WORK/gc.err")$,2> "$WORK/gc.err"; false) # gc fails for case j,' \
	-e 's,move_no_replace "$item" "$SESSIONS/$ws/$name" && continue$,move_no_replace "$item" "$SESSIONS/$ws/$name" \&\& exit 9 # killed for case j,')
[ "$(grep -c 'for case j' "$WRAPPER")" = 2 ] && pass "j: gc failure and kill point set in the scratch copy" || bad "j: scratch copy not patched"
code=$(run j env)
unset WRAPPER
[ "$code" = 9 ] && [ -n "$(ls -A "$SCRATCH/j/work/agent/sessions")" ] && grep -q '^STOP: gc exited 1' "$SCRATCH/j/work/verdict.txt" && pass "j: killed with a STOP recorded and files still staged" || bad "j: exit $code; staged: $(ls -A "$SCRATCH/j/work/agent/sessions"); verdict: $(cat "$SCRATCH/j/work/verdict.txt" 2>&1)"
code=$(run j env)
[ "$code" = 3 ] && pass "j: rerun exit 3" || bad "j: rerun exit $code"
head -1 "$SCRATCH/j/work/report.txt" | grep -q '^STOP: gc exited 1' && pass "j: rerun reports the saved STOP" || bad "j: first line: $(head -1 "$SCRATCH/j/work/report.txt")"
[ "$(grep -c 'gc start' "$SCRATCH/j/work/run.log")" = 1 ] && pass "j: rerun ran no second gc" || bad "j: gc ran $(grep -c 'gc start' "$SCRATCH/j/work/run.log") times"
[ -z "$(ls -A "$SCRATCH/j/work/agent/sessions")" ] && in_place j 1 && in_place j 2 && pass "j: rerun moved everything back" || bad "j: left in staging: $(ls -A "$SCRATCH/j/work/agent/sessions")"

echo "== k: a staged log changes after its copy was checked"
setup k
WRAPPER=$(patched k wrapper-changed-before-row-hash.sh -e 's,^[[:space:]]*row_hashes "\$TMP/logs" "\$TMP/rows",	f1=$(tr "\\0" "\\n" < "$TMP/logs" | head -1); echo "{}" >> "$f1"; touch -t 202611040000 "$f1" "${f1%/*}"; & # changed for case k,')
[ "$(grep -c 'changed for case k' "$WRAPPER")" = 1 ] && pass "k: change point set in the scratch copy" || bad "k: scratch copy not patched"
code=$(run k env)
unset WRAPPER
[ "$code" = 3 ] && head -1 "$SCRATCH/k/work/report.txt" | grep -q '^STOP: staged log .* changed after its copy was checked; nothing converted$' && pass "k: stopped before gc, exit 3" || bad "k: exit $code; first line: $(head -1 "$SCRATCH/k/work/report.txt")"
[ "$(grep -c 'gc start' "$SCRATCH/k/work/run.log")" = 0 ] && [ -z "$(find "$SCRATCH/k/work/agent/sessions" -name model-calls.pieces)" ] && pass "k: nothing converted" || bad "k: gc ran or a pieces file exists"
code=$(run k env)
[ "$code" = 0 ] && grep -q "count check passed: 2 logs converted, 2 with a verified copy and the same rows" "$SCRATCH/k/work/report.txt" && pass "k: rerun backed up the changed log and converted both" || bad "k: rerun exit $code; $(cat "$SCRATCH/k/work/report.txt")"
converted k 1 && converted k 2 && pass "k: both sessions converted after the rerun" || bad "k: not both converted"

echo "== l: another run holds the lock"
setup l
lockf -t 0 "$SCRATCH/l/work/run.lock" sleep 30 &
holder=$!
sleep 1
code=$(run l env)
kill "$holder"; wait "$holder" 2>/dev/null
[ "$code" = 1 ] && grep -q "another run holds" "$SCRATCH/l/out.txt" && pass "l: refused with exit 1" || bad "l: exit $code; $(cat "$SCRATCH/l/out.txt")"
in_place l 1 && in_place l 2 && ! converted l 1 && ! converted l 2 && pass "l: nothing staged or converted" || bad "l: sessions moved or converted"
rm -f "$SCRATCH/l/work/run.lock"; mkdir "$SCRATCH/l/work/run.lock"
code=$(run l env)
[ "$code" = 1 ] && grep -q "cannot open" "$SCRATCH/l/out.txt" && pass "l: unopenable lock file is exit 1" || bad "l: unopenable lock: exit $code; $(cat "$SCRATCH/l/out.txt")"

echo "== m: a cut-off verdict is a STOP"
setup m
printf 'count check passed: 2 logs converted' > "$SCRATCH/m/work/verdict.txt"
code=$(run m env)
[ "$code" = 3 ] && head -1 "$SCRATCH/m/work/report.txt" | grep -q '^STOP: verdict.txt holds no recognized result' && pass "m: exit 3, STOP first line" || bad "m: exit $code; $(head -1 "$SCRATCH/m/work/report.txt")"
! converted m 1 && ! converted m 2 && [ -f "$SCRATCH/m/work/verdict.txt" ] && pass "m: nothing converted, verdict.txt kept" || bad "m: converted or verdict.txt removed after a bad verdict"

echo "== r: a STOP when report.txt cannot be rewritten"
setup r
printf 'count check passed: 2 logs converted' > "$SCRATCH/r/work/verdict.txt"
echo 'count check passed: 9 logs converted, 9 with a verified copy and the same rows (this gc changed 9, reported 9)' > "$SCRATCH/r/work/report.txt"
mkdir "$SCRATCH/r/work/report.txt.part" # writing report.txt.part fails
code=$(run r env)
[ "$code" = 3 ] && [ ! -e "$SCRATCH/r/work/report.txt" ] && grep -q '^count check passed: 9' "$SCRATCH/r/work/report.txt.prev" && pass "r: exit 3, no report.txt, the earlier pass in report.txt.prev" || bad "r: exit $code; report.txt: $(head -1 "$SCRATCH/r/work/report.txt" 2>&1); prev: $(head -1 "$SCRATCH/r/work/report.txt.prev" 2>&1)"
grep -q '^STOP: verdict.txt holds no recognized result' "$SCRATCH/r/out.txt" && grep -qF 'no report from this step exists' "$SCRATCH/r/out.txt" && [ -f "$SCRATCH/r/work/verdict.txt" ] && pass "r: STOP on stderr says no report from this step exists, verdict.txt kept" || bad "r: stderr: $(cat "$SCRATCH/r/out.txt")"

echo "== s: a tab in a log path inside a session"
setup s
t1=$(sed -n 1p "$SCRATCH/s/list")
mkdir "${t1%.jsonl}/a"$'\t'"b" && cp -p "$(log_of "$t1")" "${t1%.jsonl}/a"$'\t'"b/model-calls.ndjson"
touch -t 202611040000 "${t1%.jsonl}/a"$'\t'"b/model-calls.ndjson" "${t1%.jsonl}/a"$'\t'"b" "${t1%.jsonl}"
code=$(run s env)
[ "$code" = 0 ] && grep -q 'a file path has a tab or newline' "$SCRATCH/s/work/skipped.tsv" && ! converted s 1 && in_place s 1 && pass "s: session 1 skipped and untouched" || bad "s: exit $code; skipped: $(cat "$SCRATCH/s/work/skipped.tsv")"
converted s 2 && grep -q '^count check passed: 1 logs converted' "$SCRATCH/s/work/report.txt" && pass "s: session 2 converted, count check 1 = 1" || bad "s: $(head -1 "$SCRATCH/s/work/report.txt")"

echo "== n: a nested session in a folder named like gc scratch, without the owner marker"
setup n
t1=$(sed -n 1p "$SCRATCH/n/list"); t2=$(sed -n 2p "$SCRATCH/n/list")
nd="${t1%.jsonl}/.model-calls-backfill-unmarked"
# A nested transcript with its own header and log: gc finds it by its header and converts its log.
mkdir -p "$nd/child" && cp -p "$t2" "$nd/child.jsonl" && cp -p "$(log_of "$t2")" "$nd/child/model-calls.ndjson"
touch -t 202611040000 "$nd/child/model-calls.ndjson" "$nd/child.jsonl" "$nd/child" "$nd" "${t1%.jsonl}"
nsha=$(shasum -a 256 < "$nd/child/model-calls.ndjson" | cut -d' ' -f1)
code=$(run n env)
[ "$code" = 0 ] && pass "n: exit 0" || bad "n: exit $code; $(head -1 "$SCRATCH/n/work/report.txt")"
grep -qF "$(printf '.model-calls-backfill-unmarked/child/model-calls.ndjson\t%s\t' "$nsha")" "$SCRATCH/n/work/manifest.tsv" && pass "n: the nested log has a verified copy" || bad "n: no manifest row for the nested log"
grep -q "count check passed: 3 logs converted, 3 with a verified copy" "$SCRATCH/n/work/report.txt" && [ -e "$nd/child/model-calls.pieces" ] && pass "n: gc converted it and the count check counted it (3 = 3)" || bad "n: $(cat "$SCRATCH/n/work/report.txt"); child: $(ls "$nd/child")"

echo "== o: gc fails and the run is killed before the verdict"
setup o
WRAPPER=$(patched o wrapper-gc-fails-killed-early.sh \
	-e 's,2> "$WORK/gc.err")$,2> "$WORK/gc.err"; false) # gc fails for case o,' \
	-e 's,^	\[ -s "$GCFAIL" \] && gc_status=$(head -1 "$GCFAIL")$,	exit 9 # killed for case o,')
[ "$(grep -c 'for case o' "$WRAPPER")" = 2 ] && pass "o: gc failure and kill point set in the scratch copy" || bad "o: scratch copy not patched"
code=$(run o env)
unset WRAPPER
[ "$code" = 9 ] && [ ! -e "$SCRATCH/o/work/verdict.txt" ] && [ "$(head -1 "$SCRATCH/o/work/gc-failed.txt")" = 1 ] && pass "o: killed before the verdict, gc failure recorded" || bad "o: exit $code; gc-failed: $(cat "$SCRATCH/o/work/gc-failed.txt" 2>&1)"
code=$(run o env)
[ "$code" = 3 ] && head -1 "$SCRATCH/o/work/report.txt" | grep -q '^STOP: gc exited 1' && pass "o: rerun's gc succeeded but the run still stops on the first gc's failure" || bad "o: rerun exit $code; $(head -1 "$SCRATCH/o/work/report.txt")"
in_place o 1 && in_place o 2 && pass "o: both sessions moved back" || bad "o: sessions not back in place"

echo "== t: gc fails and the run is killed before its exit status is recorded"
setup t
WRAPPER=$(patched t wrapper-gc-fails-killed-unrecorded.sh \
	-e 's,2> "$WORK/gc.err")$,2> "$WORK/gc.err"; false) # gc fails for case t,' \
	-e 's,^	gc_status=$?$,	gc_status=$?; exit 9 # killed for case t,')
[ "$(grep -c 'for case t' "$WRAPPER")" = 2 ] && pass "t: gc failure and kill point set in the scratch copy" || bad "t: scratch copy not patched"
code=$(run t env)
unset WRAPPER
[ "$code" = 9 ] && [ ! -e "$SCRATCH/t/work/gc-failed.txt" ] && [ -e "$SCRATCH/t/work/gc-running" ] && pass "t: killed before gc-failed.txt, gc-running left behind" || bad "t: exit $code; gc-failed: $(cat "$SCRATCH/t/work/gc-failed.txt" 2>&1); gc-running: $(ls "$SCRATCH/t/work/gc-running" 2>&1)"
code=$(run t env)
[ "$code" = 3 ] && head -1 "$SCRATCH/t/work/verdict.txt" | grep -q '^STOP: gc exited unknown' && pass "t: rerun's gc succeeded but the run still stops on the unrecorded gc" || bad "t: rerun exit $code; verdict: $(head -1 "$SCRATCH/t/work/verdict.txt" 2>&1)"
in_place t 1 && in_place t 2 && pass "t: both sessions moved back" || bad "t: sessions not back in place"

echo "== u: writing the staged-file list fails part-way"
setup u
# Fails only the 2nd entry of the listing of staging, as a full disk would; the per-session listings
# (one log each) and every other write are untouched.
WRAPPER=$(patched u wrapper-list-write-fails.sh \
	-e 's,^		printf .%s.0. "$f" >> "$2" || return 1$,		if [ "$kept" = 1 ] \&\& [ "$2" = "$TMP/staged" ]; then false; else printf "%s\\0" "$f" >> "$2"; fi || return 1 # write fails for case u,')
[ "$(grep -c 'write fails for case u' "$WRAPPER")" = 1 ] && pass "u: write failure set in the scratch copy" || bad "u: scratch copy not patched"
before=$(for n in 1 2; do shasum -a 256 < "$(log_of "$(sed -n "${n}p" "$SCRATCH/u/list")")" | cut -d' ' -f1; done | sort)
code=$(run u env)
unset WRAPPER
[ "$code" = 3 ] && head -1 "$SCRATCH/u/work/report.txt" | grep -q '^STOP: .*nothing converted' && pass "u: exit 3, STOP before gc" || bad "u: exit $code; first line: $(head -1 "$SCRATCH/u/work/report.txt")"
[ "$(grep -c 'gc start' "$SCRATCH/u/work/run.log")" = 0 ] && [ -z "$(find "$SCRATCH/u" -name model-calls.pieces)" ] && pass "u: gc never ran, no pieces file anywhere" || bad "u: gc ran or a pieces file exists"
after=$(find "$SCRATCH/u/work/agent/sessions" -name model-calls.ndjson -exec shasum -a 256 {} + | cut -d' ' -f1 | sort)
[ -n "$before" ] && [ "$after" = "$before" ] && pass "u: both logs still staged with their bytes unchanged" || bad "u: staged log hashes differ: before $before, after $after"
code=$(run u env)
[ "$code" = 0 ] && grep -q "count check passed: 2 logs converted, 2 with a verified copy and the same rows" "$SCRATCH/u/work/report.txt" && pass "u: rerun converted both" || bad "u: rerun exit $code; $(cat "$SCRATCH/u/work/report.txt")"
in_place u 1 && in_place u 2 && converted u 1 && converted u 2 && pass "u: both sessions back and converted after the rerun" || bad "u: not both back and converted"

echo "== v: report.txt.prev is a folder, so the earlier report cannot be retired"
setup v
mkdir "$SCRATCH/v/work/report.txt.prev"
echo 'count check passed: 9 logs converted, 9 with a verified copy and the same rows (this gc changed 9, reported 9)' > "$SCRATCH/v/work/report.txt"
cp -p "$SCRATCH/v/work/report.txt" "$SCRATCH/v/report-before"
code=$(run v env)
[ "$code" = 1 ] && grep -qF 'could not retire the previous report.txt; nothing done in this step' "$SCRATCH/v/out.txt" && pass "v: exit 1, could not retire the earlier report" || bad "v: exit $code; $(cat "$SCRATCH/v/out.txt")"
in_place v 1 && in_place v 2 && [ -z "$(ls -A "$SCRATCH/v/work/agent/sessions")" ] && [ -z "$(find "$SCRATCH/v" -name model-calls.pieces)" ] && pass "v: nothing staged, no pieces file anywhere" || bad "v: staged: $(ls -A "$SCRATCH/v/work/agent/sessions"); pieces: $(find "$SCRATCH/v" -name model-calls.pieces)"
cmp -s "$SCRATCH/v/work/report.txt" "$SCRATCH/v/report-before" && [ -z "$(ls -A "$SCRATCH/v/work/report.txt.prev")" ] && pass "v: the earlier report.txt is byte-identical, report.txt.prev untouched" || bad "v: report.txt changed or report.txt.prev written into"

echo "== w: two steps in one run; the second STOPs and cannot write report.txt"
setup w
stage_first_unbacked w
# After the first step (session 1, left in staging) has written its pass, report.txt.part becomes a
# folder and gc fails, so the second step (session 2) STOPs and cannot write report.txt.
WRAPPER=$(patched w wrapper-second-step-unwritable.sh \
	-e 's,^done 3< "$LIST"$,done 3< "$LIST"; mkdir "$REPORT.part" # report.txt unwritable after the first step for case w,' \
	-e 's,2> "$WORK/gc.err")$,2> "$WORK/gc.err"; [ ! -d "$REPORT.part" ]) # gc fails in the second step for case w,')
[ "$(grep -c 'for case w' "$WRAPPER")" = 2 ] && pass "w: unwritable report and gc failure set in the scratch copy" || bad "w: scratch copy not patched"
code=$(run w env)
unset WRAPPER
[ "$code" = 3 ] && [ ! -e "$SCRATCH/w/work/report.txt" ] && pass "w: exit 3, no report.txt" || bad "w: exit $code; report.txt: $(cat "$SCRATCH/w/work/report.txt" 2>&1)"
[ "$(grep -c 'gc start' "$SCRATCH/w/work/run.log")" = 2 ] && head -1 "$SCRATCH/w/work/verdict.txt" | grep -q '^STOP: gc exited 1' && pass "w: both steps ran gc, the second recorded a STOP" || bad "w: gc ran $(grep -c 'gc start' "$SCRATCH/w/work/run.log") times; verdict: $(cat "$SCRATCH/w/work/verdict.txt" 2>&1)"
[ "$(wc -l < "$SCRATCH/w/work/report.txt.prev" | tr -d ' ')" = 1 ] && grep -q '^count check passed: 1 logs converted, 1 with a verified copy' "$SCRATCH/w/work/report.txt.prev" && pass "w: the first step's pass is in report.txt.prev" || bad "w: report.txt.prev: $(cat "$SCRATCH/w/work/report.txt.prev" 2>&1)"
grep -q '^STOP: gc exited 1' "$SCRATCH/w/out.txt" && grep -qF 'no report from this step exists' "$SCRATCH/w/out.txt" && pass "w: STOP on stderr says no report from this step exists" || bad "w: output: $(cat "$SCRATCH/w/out.txt")"

echo "== p: something recreates a staged session's folder while it is staged"
setup p
t1=$(sed -n 1p "$SCRATCH/p/list")
WRAPPER=$(patched p wrapper-folder-recreated.sh -e "s,^[[:space:]]*log \"gc start\"\$,	mkdir -p '${t1%.jsonl}'; log \"gc start\" # recreated for case p,")
[ "$(grep -c 'recreated for case p' "$WRAPPER")" = 1 ] && pass "p: recreate point set in the scratch copy" || bad "p: scratch copy not patched"
code=$(run p env)
[ "$code" = 3 ] && head -1 "$SCRATCH/p/work/report.txt" | grep -q '^STOP: 2 staged items not moved back: .*Count check: count check passed: 2 logs converted' && pass "p: exit 3, STOP names the collision and keeps the count check" || bad "p: exit $code; $(head -1 "$SCRATCH/p/work/report.txt")"
in_place p 2 && [ ! -e "$t1" ] && pass "p: session 2 moved back, session 1's transcript kept staged with its folder" || bad "p: session 2 not back, or session 1's transcript moved back"
code=$(run p env)
[ "$code" = 3 ] && [ "$(grep -c 'gc start' "$SCRATCH/p/work/run.log")" = 1 ] && pass "p: rerun stops again without a second gc" || bad "p: rerun exit $code"
# The hand merge: the recreated folder is empty here, so removing it is the whole merge.
rmdir "${t1%.jsonl}"
code=$(run p env)
unset WRAPPER
[ "$code" = 0 ] && grep -q '^count check passed: 2 logs converted' "$SCRATCH/p/work/report.txt" && in_place p 1 && converted p 1 && pass "p: after the merge, rerun moves session 1 back and publishes the pass" || bad "p: exit $code; $(head -3 "$SCRATCH/p/work/report.txt")"

echo "== q: sessions in a dot-prefixed workspace folder (gc does not scan these)"
setup q
ws=$(basename "$(dirname "$(sed -n 1p "$SCRATCH/q/list")")")
mv "$SCRATCH/q/sessions/$ws" "$SCRATCH/q/sessions/.dot$ws" && touch -t 202611040000 "$SCRATCH/q/sessions/.dot$ws"
sed -i '' "s|/sessions/$ws/|/sessions/.dot$ws/|" "$SCRATCH/q/list"
code=$(run q env)
[ "$code" = 0 ] && grep -q '^count check passed: 0 logs converted' "$SCRATCH/q/work/report.txt" && pass "q: exit 0, gc converted nothing there and the count check agrees" || bad "q: exit $code; $(head -1 "$SCRATCH/q/work/report.txt")"
in_place q 1 && in_place q 2 && [ -z "$(ls -A "$SCRATCH/q/work/agent/sessions")" ] && pass "q: both sessions moved back, staging empty" || bad "q: staged: $(ls -A "$SCRATCH/q/work/agent/sessions")"
ssh -n -o BatchMode=yes "$REMOTE" "rm -rf $RROOT"
[ $fail = 0 ] && echo "ALL PASS" || echo "SOME FAILED"
exit $fail
