#!/bin/bash
# Back up each idle session's model-call logs to another machine, verify the copy there, and only
# then convert the session's logs to the compact form with `omp gc --model-calls --apply`.
#
# A session is converted only when every one of its logs (and its pieces file, if one already
# exists) has a copy on the remote whose SHA-256 matches the local compressed bytes. Any failed
# step skips the whole session and lists it in skipped.tsv. Right before gc, each staged log's bytes
# must still have a verified copy, and its rows are hashed through omp's own reader
# (hash-model-call-rows.ts). After gc, every changed log must have a verified copy of its pre-gc
# bytes and the same rows: a late writer's rows show up as a difference. A mismatch stops the run and
# becomes the first line of report.txt.
#
# report.txt holds only this invocation's results. The run has two steps (finish whatever an earlier
# run left in staging, then convert the new list); each step first renames any report.txt to
# report.txt.prev (replacing an older one) and exits 1 if it cannot. A step that writes a report puts
# in it its own result plus the results this invocation's earlier step wrote, never a report from an
# earlier invocation. When a STOP cannot be written to report.txt, it goes to stderr and no
# report.txt exists. A run with nothing to report leaves no report.txt.
#
# usage: back-up-then-convert-model-call-logs.sh --sessions-list FILE --work-dir DIR
#          [--sessions-root DIR] [--remote HOST] [--remote-root PATH]
#   --sessions-list  one root transcript path (<sessions-root>/<workspace>/<name>.jsonl) per line
#   --work-dir       manifest.tsv, skipped.tsv, run.log, report.txt, gc.json and the staging folder
#   --sessions-root  default ~/.omp/agent/sessions
#   --remote         ssh host, default macmini
#   --remote-root    folder on the remote, default omp-model-call-originals
# env BACKFILL_SSH   ssh command to use (default ssh); the rehearsal points it at a fault shim.
# Pauses while memory pressure is 2 or more, while <work-dir>/pause exists, or while ci-local runs.
#
# Resume: rerun with the same arguments. Anything left in staging is checked first: each staged file
# whose current bytes lack a verified copy is backed up before gc runs (an interrupted gc can leave a
# new pieces file beside an unswapped log), and pending.tsv keeps every log's bytes and rows from
# before its first gc so the count check spans the interruption. When verdict.txt exists, the count
# check already ran: the rerun only moves the rest back, never runs gc again. Files with a manifest
# row for their current SHA-256 are not copied again. Remote copies are named <rel>.<sha256>.zst, so
# nothing overwrites an earlier copy.
# A STOP from the count check (after gc) is sticky: every rerun stops again until someone checks the
# logs named in run.log by hand and then deletes verdict.txt, pending.tsv and gc-failed.txt (and
# gc-running, if present). A STOP before gc
# ("nothing converted") is not sticky: no bytes were converted, so a rerun simply retries.
# A path recreated while its session was staged (a live omp process writing a model call can recreate
# the session folder) is never replaced: the move back leaves that item (and its session's transcript)
# in staging, lists it in collisions.tsv and stops with the count check's result in the STOP line.
# Every rerun stops again until someone merges each staged item into its original path by hand and
# empties staging; the next rerun then acts on the saved count check.
# One run per work dir: the script holds an flock on <work-dir>/run.lock through file descriptor 9
# for its whole run. The OS frees it when the script and every child that inherited the descriptor
# have exited (an ssh control master can keep it up to its 60 s ControlPersist).
# Not detected: a writer that appends only a bare newline to a log whose last row has none (omp can do
# this when it ends an unterminated log before its next row). Rows are unchanged, so nothing is lost:
# the bytes gc converted are the remote copy plus that newline.
# exit 0 = done; 1 = usage or environment error, another run holds the lock, or report.txt could not
# be retired or a pass could not be written to it; 3 = STOP (count check failed, or a staged file could
# not be backed up).
set -u

LIST= WORK= SESSIONS=$HOME/.omp/agent/sessions REMOTE=macmini REMOTE_ROOT=omp-model-call-originals
while [ $# -gt 0 ]; do
	case $1 in
	--sessions-list) LIST=$2; shift 2 ;;
	--work-dir) WORK=$2; shift 2 ;;
	--sessions-root) SESSIONS=$2; shift 2 ;;
	--remote) REMOTE=$2; shift 2 ;;
	--remote-root) REMOTE_ROOT=$2; shift 2 ;;
	*) echo "unknown argument: $1" >&2; exit 1 ;;
	esac
done
[ -n "$LIST" ] && [ -n "$WORK" ] || { echo "need --sessions-list and --work-dir" >&2; exit 1; }
[ -f "$LIST" ] || { echo "sessions list not found: $LIST" >&2; exit 1; }
# Absolute paths: gc runs from $HOME, where a relative work dir would name some other tree.
# Logical pwd (not -P) so the sessions list's paths still start with $SESSIONS.
mkdir -p "$WORK" && WORK=$(cd "$WORK" && pwd) || { echo "work dir not usable: $WORK" >&2; exit 1; }
SESSIONS=$(cd "$SESSIONS" && pwd) || { echo "sessions root not found: $SESSIONS" >&2; exit 1; }
for tool in zstd shasum omp jq python3 bun uuidgen; do command -v $tool >/dev/null || { echo "missing tool: $tool" >&2; exit 1; }; done
HERE=$(cd "$(dirname "$0")" && pwd)
[ -f "$HERE/hash-model-call-rows.ts" ] || { echo "missing hash-model-call-rows.ts beside this script" >&2; exit 1; }
# One run at a time per work dir. The lock lives on this shell's descriptor 9, not in a separate lock
# process that could die first; python3 only takes it (flock locks belong to the open file).
exec 9>> "$WORK/run.lock" || { echo "cannot open $WORK/run.lock" >&2; exit 1; }
python3 -c 'import fcntl; fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)' 2> /dev/null ||
	{ echo "another run holds $WORK/run.lock" >&2; exit 1; }

STAGE=$WORK/agent
MAN=$WORK/manifest.tsv     # copied <rel> <sha256 of original> <sha256 of .zst> <bytes> <zst bytes>
SKIPPED=$WORK/skipped.tsv  # <session or file> <reason>
LOG=$WORK/run.log
REPORT=$WORK/report.txt
PENDING=$WORK/pending.tsv  # <rel> <sha256 before the first gc> <rows sha256 before the first gc>
VERDICT=$WORK/verdict.txt # the count check's result: written before the move back; kept after a STOP
GCFAIL=$WORK/gc-failed.txt # first nonzero gc exit and its stderr, kept until a person clears it
GCRUN=$WORK/gc-running     # exists from just before gc starts until its exit status is recorded
mkdir -p "$STAGE/sessions"
touch "$MAN" "$SKIPPED"
# Staging must be a rename, never a copy: a half-copied session would look like a gc change.
[ "$(stat -f %d "$STAGE/sessions")" = "$(stat -f %d "$SESSIONS")" ] || { echo "work dir and sessions root are on different filesystems" >&2; exit 1; }
TMP=$(mktemp -d "${TMPDIR:-/tmp}/back-up-then-convert.XXXXXX")
trap 'rm -rf "$TMP"' EXIT
# Results this invocation has written to report.txt. It lives in $TMP, which is new for each
# invocation and removed at exit, so no earlier invocation's report can ever be carried forward.
RUNRES=$TMP/run-results
: > "$RUNRES" || { echo "cannot write $RUNRES" >&2; exit 1; }
# Every remote call is either `remote_put` (stdin from a file) or `remote` (stdin closed), so no ssh
# call can read a loop's input. Loops also read from fds 3 and 4, never stdin.
SSH=(${BACKFILL_SSH:-ssh} -o BatchMode=yes -o ConnectTimeout=10 -o ControlMaster=auto
	-o "ControlPath=/tmp/back-up-ssh-%C" -o ControlPersist=60 "$REMOTE")
remote() { "${SSH[@]}" "$1" < /dev/null; }
remote_put() { "${SSH[@]}" "$1" < "$2"; }

log() { echo "$(date -u +%T) $*" | tee -a "$LOG"; }
die() { log "STOP: $*"; exit 1; }
sha() { shasum -a 256 | cut -d' ' -f1; }
skip() { printf '%s\t%s\n' "$1" "$2" >> "$SKIPPED"; log "skip $1: $2"; }
has_copy() { grep -qF "$(printf 'copied\t%s\t%s\t' "$1" "$2")" "$MAN"; }
# move_no_replace <src> <dest>: one atomic rename that fails if <dest> exists (macOS renamex_np with
# RENAME_EXCL), so a file a session writer recreates meanwhile is never replaced. Plain `mv` checks
# then renames, and moves a directory into an existing one.
move_no_replace() {
	python3 -c 'import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
if libc.renamex_np(os.fsencode(sys.argv[1]), os.fsencode(sys.argv[2]), 4) != 0:
    sys.exit(sys.argv[2] + ": " + os.strerror(ctypes.get_errno()))' "$1" "$2" < /dev/null
}

gate() {
	while [ "$(sysctl -n kern.memorystatus_vm_pressure_level)" -ge 2 ] || [ -e "$WORK/pause" ] || pgrep -f ci-local >/dev/null; do
		log "paused (memory pressure, pause file or ci-local)"
		sleep 15
	done
}

# Copy one file to the remote and verify it there. On failure returns non-zero with the reason in $why.
back_up() {
	local f=$1 rel=$2 osha=$3 z=$TMP/file.zst zsha rsha q part
	why=
	nice -n 10 zstd -q -3 -T2 -f -o "$z" "$f" || { why="compress failed"; return 1; }
	[ "$(zstd -q -dc "$z" | sha)" = "$osha" ] || { why="compressed copy does not decode to the original"; return 1; }
	zsha=$(sha < "$z")
	q=$(printf %q "$REMOTE_ROOT/$rel.$osha.zst")
	# A temporary name of its own, so two runs never write or check the same partial file.
	part=$q.part.$(uuidgen)
	remote_put "mkdir -p \"\$(dirname $q)\" && cat > $part" "$z" || { why="copy to $REMOTE failed"; return 1; }
	rsha=$(remote "shasum -a 256 $part | cut -d' ' -f1") || { why="checksum on $REMOTE could not be read"; return 1; }
	[ "$rsha" = "$zsha" ] || { why="checksum on $REMOTE differs ($rsha, expected $zsha)"; return 1; }
	remote "mv $part $q" || { why="rename on $REMOTE failed"; return 1; }
	printf 'copied\t%s\t%s\t%s\t%s\t%s\n' "$rel" "$osha" "$zsha" "$(stat -f %z "$f")" "$(stat -f %z "$z")" >> "$MAN"
}

# list_files <dir> <out>: every model-call log and pieces file under <dir>, NUL-separated, into <out>.
# Skips only what gc skips: files inside a gc scratch folder (.model-calls-backfill-*) that holds gc's
# owner marker (.omp-backfill-owner). A killed gc leaves one, the next gc sweeps it, and its files are
# rewrites, not originals. A folder with that name but no marker is listed like any other, because gc
# converts the logs in it. Fails when find fails or any write to <out> fails or comes up short, so a
# partial listing is never trusted.
list_files() {
	local f d kept=0 owned=()
	find "$1" -type f -name .omp-backfill-owner -print0 > "$2.owners" || return 1
	while IFS= read -r -d '' f <&4; do
		d=${f%/*}
		case ${d##*/} in .model-calls-backfill-*) owned+=("$d/") ;; esac
	done 4< "$2.owners"
	rm -f "$2.owners"
	find "$1" \( -name model-calls.ndjson -o -name model-calls.pieces \) -print0 > "$2.all" || return 1
	: > "$2" || return 1
	while IFS= read -r -d '' f <&4; do
		for d in ${owned[@]+"${owned[@]}"}; do
			case $f in "$d"*) continue 2 ;; esac
		done
		printf '%s\0' "$f" >> "$2" || return 1
		kept=$((kept + 1))
	done 4< "$2.all"
	rm -f "$2.all"
	# Count the entries back: a full disk can lose bytes without every write reporting it.
	[ "$(tr -cd '\0' < "$2" | wc -c | tr -d ' ')" = "$kept" ] || return 1
	return 0
}

# retire_report: rename any report.txt to report.txt.prev (replacing an older .prev only when it is a
# regular file), then make sure no report.txt is left. Runs before anything in a step can convert or
# STOP, so a report from an earlier step or invocation never reads as this step's.
retire_report() {
	if [ -e "$REPORT" ]; then
		{ [ ! -e "$REPORT.prev" ] || [ -f "$REPORT.prev" ]; } && mv -f "$REPORT" "$REPORT.prev" ||
			die "could not retire the previous report.txt; nothing done in this step"
	fi
	[ ! -e "$REPORT" ] || die "could not retire the previous report.txt; nothing done in this step"
}

# write_report <file>: publish <file> as report.txt (retire_report already moved any old one away).
write_report() {
	cat "$1" > "$REPORT.part" && mv "$REPORT.part" "$REPORT" && return 0
	rm -f "$REPORT.part" 2> /dev/null
	return 1
}

# stop_report <message>: write report.txt with <message> as its first line, followed by the results
# this invocation's earlier step wrote, then exit 3. When report.txt cannot be written (a full disk,
# say), the STOP goes to stderr. Any saved STOP stays in verdict.txt either way.
stop_report() {
	if ! { { echo "STOP: $1" && cat "$RUNRES"; } > "$TMP/report" && write_report "$TMP/report"; }; then
		printf 'STOP: %s\n%s\n' "$1" "report.txt could not be written; no report from this step exists (the previous one, if any, is report.txt.prev)" >&2
	fi
	log "STOP: $1"
	exit 3
}

# finish_verdict: act on the count check's result, recorded in VERDICT before the move back.
# A STOP keeps VERDICT and PENDING, so every rerun stops again until a person clears them. Only one
# complete pass line (newline included) counts as a pass; anything else (an empty or cut-off file) is
# a STOP. A pass goes into report.txt after this invocation's earlier results; VERDICT and PENDING go
# only after that report is written.
finish_verdict() {
	local v pass='^count check passed: [0-9]+ logs converted, [0-9]+ with a verified copy and the same rows \(this gc changed [0-9]+, reported [0-9]+\)$'
	v=$(cat "$VERDICT")
	if [ "$(wc -l < "$VERDICT" | tr -d ' ')" = 1 ] && [[ $v =~ $pass ]]; then
		{ cat "$RUNRES" && echo "$v"; } > "$TMP/report" && write_report "$TMP/report" ||
			die "could not write report.txt; verdict.txt, pending.tsv and gc-failed.txt were not removed"
		mv "$TMP/report" "$RUNRES" || die "could not record this run's results; verdict.txt, pending.tsv and gc-failed.txt were not removed"
		rm -f "$PENDING" "$VERDICT" "$GCFAIL"
		log "$v"
	elif [[ $v == "STOP: "* ]]; then
		stop_report "${v#STOP: }"
	else
		stop_report "verdict.txt holds no recognized result ($(head -c 200 "$VERDICT")); check by hand"
	fi
}

# row_hashes <NUL-separated log paths> <out>: "<rows sha256>\t<path>" per log, via omp's reader.
row_hashes() { nice -n 10 bun "$HERE/hash-model-call-rows.ts" < "$1" > "$2"; }

# Convert everything staged, check the counts, then move it all back. Safe to rerun after an
# interruption at any point: PENDING keeps the bytes and rows each log had before its first gc, and
# VERDICT holds the count check's result from before the move back until it is acted on.
convert_and_return() {
	retire_report
	if [ -z "$(ls -A "$STAGE/sessions")" ]; then
		if [ -e "$VERDICT" ]; then finish_verdict; return 0; fi
		[ -e "$PENDING" ] && stop_report "staging is empty but pending.tsv has no recorded count check; check by hand"
		# Nothing to do in this step: put back this invocation's earlier results, if any.
		[ ! -s "$RUNRES" ] || write_report "$RUNRES" || die "could not rewrite report.txt with this run's earlier results (they are in report.txt.prev)"
		return 0
	fi
	if [ -e "$VERDICT" ]; then
		log "count check already recorded ($(head -1 "$VERDICT")); moving the rest back without another gc"
	else
		check_and_convert
	fi
	move_back || stop_report "$(wc -l < "$WORK/collisions.tsv" | tr -d ' ') staged items not moved back: something recreated their original paths while they were staged (see collisions.tsv); they stay in $STAGE/sessions. Count check: $(head -1 "$VERDICT"). Merge each by hand into its original path, empty staging, then rerun"
	finish_verdict
}

# Steps 1-3 for everything staged; ends by writing VERDICT.
check_and_convert() {
	local f rel s r psha prows changed_now=0 changed_total=0 uncopied=0 rows_differ=0 nlogs=0 gc_converted gc_status
	list_files "$STAGE/sessions" "$TMP/staged" || stop_report "could not list the staged files; nothing converted"

	# 1. Every staged log and pieces file needs a verified copy of its current bytes before gc runs.
	#    After an interrupted gc this backs up the new pieces file that sits beside a not-yet-swapped log.
	while IFS= read -r -d '' f <&4; do
		rel=${f#"$STAGE/sessions/"}
		s=$(sha < "$f")
		has_copy "$rel" "$s" && continue
		log "staged file without a verified copy, backing it up: $rel"
		back_up "$f" "$rel" "$s" || stop_report "staged file $rel has no verified copy and backing it up failed: $why; nothing converted"
	done 4< "$TMP/staged"

	# 2. Each log's rows (omp's reader), then its bytes, right before this gc. The bytes must still have
	#    a verified copy; a log that changed meanwhile stops the run before anything is converted. Every
	#    list written here is counted back, so a full disk cannot drop a log from the checks.
	: > "$TMP/logs" || stop_report "could not write the staged log list; nothing converted"
	while IFS= read -r -d '' f <&4; do
		[ "$(basename "$f")" = model-calls.ndjson ] || continue
		printf '%s\0' "$f" >> "$TMP/logs" || stop_report "could not write the staged log list; nothing converted"
		nlogs=$((nlogs + 1))
	done 4< "$TMP/staged"
	[ "$(tr -cd '\0' < "$TMP/logs" | wc -c | tr -d ' ')" = "$nlogs" ] || stop_report "the staged log list is short of $nlogs entries; nothing converted"
	row_hashes "$TMP/logs" "$TMP/rows" || stop_report "could not hash the staged logs' rows; nothing converted"
	[ "$(wc -l < "$TMP/rows" | tr -d ' ')" = "$nlogs" ] || stop_report "row hashes cover fewer or more than the $nlogs staged logs; nothing converted"
	: > "$TMP/before" || stop_report "could not write the pre-gc hashes; nothing converted"
	while IFS=$'\t' read -r r f <&4; do
		rel=${f#"$STAGE/sessions/"}
		[ "$r" != unreadable ] || stop_report "omp cannot read staged log $rel; nothing converted"
		s=$(sha < "$f")
		has_copy "$rel" "$s" || stop_report "staged log $rel changed after its copy was checked; nothing converted"
		printf '%s\t%s\t%s\n' "$rel" "$s" "$r" >> "$TMP/before" || stop_report "could not write the pre-gc hashes; nothing converted"
	done 4< "$TMP/rows"
	[ "$(wc -l < "$TMP/before" | tr -d ' ')" = "$nlogs" ] || stop_report "the pre-gc hashes are short of $nlogs logs; nothing converted"
	if [ ! -s "$PENDING" ]; then
		cp "$TMP/before" "$PENDING.part" && mv "$PENDING.part" "$PENDING" || die "could not write pending.tsv"
	fi

	# A gc whose exit status was never recorded (the run was killed, or the write failed, after gc
	# started) counts as failed, so the STOP is sticky even when this rerun's gc succeeds.
	if [ -e "$GCRUN" ] && [ ! -s "$GCFAIL" ]; then
		printf 'unknown\n- an earlier gc ended without its exit status being recorded\n' > "$GCFAIL.part" && mv "$GCFAIL.part" "$GCFAIL" || die "could not record the unrecorded gc"
	fi
	: > "$GCRUN" || die "could not mark gc as running"
	log "gc start"
	(cd "$HOME" && nice -n 10 omp gc --model-calls --apply --json --agent-dir "$STAGE" > "$WORK/gc.json" 2> "$WORK/gc.err")
	gc_status=$?
	# A failed gc is recorded before anything else, so a crash before the verdict cannot lose it; a
	# rerun's gc (which may succeed on already-converted logs) never replaces the first failure.
	if [ "$gc_status" != 0 ] && [ ! -s "$GCFAIL" ]; then
		{ echo "$gc_status"; cat "$WORK/gc.err"; } > "$GCFAIL.part" && mv "$GCFAIL.part" "$GCFAIL" || die "could not record the gc failure"
	fi
	rm -f "$GCRUN" || die "could not clear gc-running"
	[ -s "$GCFAIL" ] && gc_status=$(head -1 "$GCFAIL")
	gc_converted=$(jq -r '.modelCalls.converted // "unknown"' "$WORK/gc.json" 2>/dev/null || echo unknown)
	log "gc done: exit $gc_status, converted $gc_converted"

	# 3a. This gc: logs it changed must equal what it reports.
	while IFS=$'\t' read -r rel s r <&4; do
		[ "$(sha < "$STAGE/sessions/$rel")" = "$s" ] || changed_now=$((changed_now + 1))
	done 4< "$TMP/before"
	# 3b. Since the first gc: every changed log needs a verified copy of its bytes from before, and the
	#     same rows. Rows that differ mean a writer appended after the pre-gc hash.
	: > "$TMP/changed"
	while IFS=$'\t' read -r rel psha prows <&4; do
		f=$STAGE/sessions/$rel
		if [ ! -e "$f" ]; then uncopied=$((uncopied + 1)); log "staged log missing after gc: $rel"; continue; fi
		[ "$(sha < "$f")" = "$psha" ] && continue
		changed_total=$((changed_total + 1))
		has_copy "$rel" "$psha" || { uncopied=$((uncopied + 1)); log "converted without a verified copy: $rel"; }
		printf '%s\0' "$f" >> "$TMP/changed"
	done 4< "$PENDING"
	if row_hashes "$TMP/changed" "$TMP/rows-after"; then
		while IFS=$'\t' read -r r f <&4; do
			rel=${f#"$STAGE/sessions/"}
			prows=$(awk -F'\t' -v rel="$rel" '$1 == rel { print $3 }' "$PENDING")
			[ -n "$prows" ] && [ "$r" = "$prows" ] || { rows_differ=$((rows_differ + 1)); log "rows differ after gc: $rel (before $prows, now $r)"; }
		done 4< "$TMP/rows-after"
	else
		rows_differ=$changed_total; log "could not hash the converted logs' rows"
	fi

	if [ "$uncopied" -gt 0 ] || [ "$rows_differ" -gt 0 ] || [ "$gc_converted" != "$changed_now" ]; then
		echo "STOP: count check failed: $changed_total logs converted, $((changed_total - uncopied)) with a verified copy, $rows_differ with different rows; this gc changed $changed_now and reported $gc_converted"
	elif [ "$gc_status" != 0 ]; then
		echo "STOP: gc exited $gc_status (see gc-failed.txt): $(grep -m1 '^- ' "$GCFAIL" || sed -n 2p "$GCFAIL"); counts matched: $changed_total converted, all with a verified copy and the same rows"
	else
		echo "count check passed: $changed_total logs converted, $changed_total with a verified copy and the same rows (this gc changed $changed_now, reported $gc_converted)"
	fi > "$VERDICT.part" && mv "$VERDICT.part" "$VERDICT" || die "could not record the count check"
}

# move_back: move everything staged back to its original path, never replacing anything there.
# A path that something recreated while the session was staged (a live omp process can recreate the
# session folder when it writes a model call) is a collision: that item stays in staging, along with
# the transcript of a session whose folder collided, and is listed in collisions.tsv. Everything else
# still moves back. Returns 1 when anything collided.
move_back() {
	local wsdir ws pass item name collided=0 d skip_item
	: > "$WORK/collisions.tsv"
	# Folders first, transcripts last: a session is resumable only once its transcript is back, so an
	# interruption here never lets a resumed session create a new folder where the old one belongs.
	# Every workspace and item, dot-prefixed names included (.[!.]* and ..?* skip only . and ..).
	for wsdir in "$STAGE/sessions"/*/ "$STAGE/sessions"/.[!.]*/ "$STAGE/sessions"/..?*/; do
		[ -d "$wsdir" ] || continue
		ws=$(basename "$wsdir")
		local dirs_collided=()
		for pass in dirs files; do
			for item in "$wsdir".[!.]* "$wsdir"..?* "$wsdir"*; do
				[ -e "$item" ] || continue
				if [ -d "$item" ]; then [ $pass = dirs ] || continue; else [ $pass = files ] || continue; fi
				name=$(basename "$item")
				skip_item=0
				for d in ${dirs_collided[@]+"${dirs_collided[@]}"}; do
					case $name in "$d.jsonl" | ".$d.jsonl."*) skip_item=1 ;; esac
				done
				if [ $skip_item = 0 ] && [ ! -e "$SESSIONS/$ws/$name" ] && [ ! -L "$SESSIONS/$ws/$name" ]; then
					move_no_replace "$item" "$SESSIONS/$ws/$name" && continue
					[ -e "$SESSIONS/$ws/$name" ] || die "move back failed (left in staging): $item"
				fi
				collided=$((collided + 1))
				[ -d "$item" ] && dirs_collided+=("$name")
				printf '%s/%s\t%s\n' "$ws" "$name" "$([ $skip_item = 1 ] && echo "kept with its folder" || echo "original path recreated")" >> "$WORK/collisions.tsv"
				log "not moved back: $ws/$name ($([ $skip_item = 1 ] && echo "kept with its folder" || echo "original path recreated while staged"))"
			done
		done
		[ -n "$(ls -A "$wsdir")" ] || rmdir "$wsdir" || die "could not remove empty staging folder: $wsdir"
	done
	[ "$collided" = 0 ] || return 1
	# Fail closed: nothing may stay staged once the move back reports success.
	[ -z "$(ls -A "$STAGE/sessions")" ] || die "staging not empty after the move back: $(ls -A "$STAGE/sessions" | head -5 | tr '\n' ' ')"
	rm -f "$WORK/collisions.tsv"
	log "moved back"
}

# Resume: finish anything an interrupted run left in staging first.
convert_and_return

while IFS= read -r transcript <&3; do
	[ -n "$transcript" ] || continue
	gate
	base=${transcript%.jsonl}
	ws=$(basename "$(dirname "$transcript")")
	name=$(basename "$base")
	# manifest.tsv, pending.tsv and skipped.tsv are tab-separated lines: a tab or newline in a path
	# would split its record, so such a session is never touched.
	case $transcript in *$'\t'* | *$'\n'*) skip "$(printf %q "$name")" "tab or newline in its path"; continue ;; esac
	[ -d "$base" ] || { skip "$name" "session folder missing"; continue; }
	if [ -n "$(lsof +D "$base" 2>/dev/null)" ] || [ -n "$(lsof "$transcript" 2>/dev/null)" ]; then skip "$name" "files open"; continue; fi
	if [ -n "$(find "$base" "$transcript" -mtime -1 -print -quit)" ]; then skip "$name" "changed in the last day"; continue; fi

	list_files "$base" "$TMP/session" || { skip "$name" "could not list its files"; continue; }
	if tr '\0' '\n' < "$TMP/session" | grep -q $'\t' || [ "$(tr -cd '\0' < "$TMP/session" | wc -c)" -ne "$(tr '\0' '\n' < "$TMP/session" | wc -l)" ]; then
		skip "$name" "a file path has a tab or newline"; continue
	fi
	while IFS= read -r -d '' f <&4; do
		gate
		rel=${f#"$SESSIONS/"}
		mtime=$(stat -f %m "$f")
		s=$(sha < "$f")
		has_copy "$rel" "$s" && continue
		back_up "$f" "$rel" "$s" || { skip "$rel" "$why"; continue; }
		[ "$(stat -f %m "$f")" = "$mtime" ] || skip "$rel" "changed during copy"
	done 4< "$TMP/session"

	# The guard: list the files again and stage the session only when each one's current bytes
	# have a verified copy.
	list_files "$base" "$TMP/check" || { skip "$name" "could not list its files"; continue; }
	n=0 missing=0
	while IFS= read -r -d '' f <&4; do
		n=$((n + 1))
		has_copy "${f#"$SESSIONS/"}" "$(sha < "$f")" || missing=$((missing + 1))
	done 4< "$TMP/check"
	[ "$n" -gt 0 ] || { skip "$name" "no model-call logs"; continue; }
	[ "$missing" -eq 0 ] || { skip "$name" "$missing of $n files have no verified copy; not converted"; continue; }
	if [ -n "$(lsof +D "$base" 2>/dev/null)" ] || [ -n "$(find "$base" "$transcript" -mtime -1 -print -quit)" ]; then skip "$name" "became active"; continue; fi
	mkdir -p "$STAGE/sessions/$ws"
	# Transcript first: once it is gone the session cannot be resumed, so nothing recreates its folder.
	for item in "$transcript" "$SESSIONS/$ws/.$name.jsonl".* "$base"; do
		[ -e "$item" ] || continue
		move_no_replace "$item" "$STAGE/sessions/$ws/$(basename "$item")" || die "stage move failed: $item"
	done
	log "staged $name ($n files backed up)"
done 3< "$LIST"

convert_and_return
log "done; skipped: $(wc -l < "$SKIPPED" | tr -d ' ') entries in $SKIPPED"
