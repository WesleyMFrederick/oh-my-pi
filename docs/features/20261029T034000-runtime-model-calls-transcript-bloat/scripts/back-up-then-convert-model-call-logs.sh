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
# logs named in run.log by hand and then deletes verdict.txt and pending.tsv. A STOP before gc
# ("nothing converted") is not sticky: no bytes were converted, so a rerun simply retries.
# One run per work dir: the script holds an flock on <work-dir>/run.lock through file descriptor 9
# for its whole run. The OS frees it when the script and every child that inherited the descriptor
# have exited (an ssh control master can keep it up to its 60 s ControlPersist).
# Not detected: a writer that appends only a bare newline to a log whose last row has none (omp can do
# this when it ends an unterminated log before its next row). Rows are unchanged, so nothing is lost:
# the bytes gc converted are the remote copy plus that newline.
# exit 0 = done; 1 = usage or environment error, or another run holds the lock; 3 = STOP (count
# check failed, or a staged file could not be backed up).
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
mkdir -p "$STAGE/sessions"
touch "$MAN" "$SKIPPED"
# Staging must be a rename, never a copy: a half-copied session would look like a gc change.
[ "$(stat -f %d "$STAGE/sessions")" = "$(stat -f %d "$SESSIONS")" ] || { echo "work dir and sessions root are on different filesystems" >&2; exit 1; }
TMP=$(mktemp -d "${TMPDIR:-/tmp}/back-up-then-convert.XXXXXX")
trap 'rm -rf "$TMP"' EXIT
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
# Skips gc's own scratch folders (.model-calls-backfill-*): a killed gc leaves one, the next gc sweeps
# it, and its files are rewrites, not originals. Fails when find fails, so a partial listing is never
# trusted.
list_files() {
	find "$1" -type d -name '.model-calls-backfill-*' -prune -o \
		\( -name model-calls.ndjson -o -name model-calls.pieces \) -print0 > "$2"
}

# stop_report <message>: make <message> the first line of report.txt (once), then exit 3.
stop_report() {
	if [ "$(head -1 "$REPORT" 2>/dev/null)" != "STOP: $1" ]; then
		(
			echo "STOP: $1" || exit 1
			if [ -f "$REPORT" ]; then cat "$REPORT" || exit 1; fi
		) > "$REPORT.part" && mv "$REPORT.part" "$REPORT"
	fi
	log "STOP: $1"
	exit 3
}

# finish_verdict: act on the count check's result, recorded in VERDICT before the move back.
# A STOP keeps VERDICT and PENDING, so every rerun stops again until a person clears them. Only one
# complete pass line (newline included) counts as a pass; anything else (an empty or cut-off file) is
# a STOP. VERDICT and PENDING go only after the pass is safely in report.txt.
finish_verdict() {
	local v pass='^count check passed: [0-9]+ logs converted, [0-9]+ with a verified copy and the same rows \(this gc changed [0-9]+, reported [0-9]+\)$'
	v=$(cat "$VERDICT")
	if [ "$(wc -l < "$VERDICT" | tr -d ' ')" = 1 ] && [[ $v =~ $pass ]]; then
		(
			if [ -f "$REPORT" ]; then cat "$REPORT" || exit 1; fi
			echo "$v"
		) > "$REPORT.part" && mv "$REPORT.part" "$REPORT" || die "could not write report.txt; verdict.txt and pending.tsv kept"
		rm -f "$PENDING" "$VERDICT"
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
	if [ -z "$(ls -A "$STAGE/sessions")" ]; then
		if [ -e "$VERDICT" ]; then finish_verdict; return 0; fi
		[ -e "$PENDING" ] && stop_report "staging is empty but pending.tsv has no recorded count check; check by hand"
		return 0
	fi
	if [ -e "$VERDICT" ]; then
		log "count check already recorded ($(head -1 "$VERDICT")); moving the rest back without another gc"
	else
		check_and_convert
	fi
	move_back
	finish_verdict
}

# Steps 1-3 for everything staged; ends by writing VERDICT.
check_and_convert() {
	local f rel s r psha prows changed_now=0 changed_total=0 uncopied=0 rows_differ=0 gc_converted gc_status
	list_files "$STAGE/sessions" "$TMP/staged" || stop_report "could not list the staged files"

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
	#    a verified copy; a log that changed meanwhile stops the run before anything is converted.
	: > "$TMP/logs"
	while IFS= read -r -d '' f <&4; do
		[ "$(basename "$f")" = model-calls.ndjson ] && printf '%s\0' "$f" >> "$TMP/logs"
	done 4< "$TMP/staged"
	row_hashes "$TMP/logs" "$TMP/rows" || stop_report "could not hash the staged logs' rows; nothing converted"
	: > "$TMP/before"
	while IFS=$'\t' read -r r f <&4; do
		rel=${f#"$STAGE/sessions/"}
		[ "$r" != unreadable ] || stop_report "omp cannot read staged log $rel; nothing converted"
		s=$(sha < "$f")
		has_copy "$rel" "$s" || stop_report "staged log $rel changed after its copy was checked; nothing converted"
		printf '%s\t%s\t%s\n' "$rel" "$s" "$r" >> "$TMP/before"
	done 4< "$TMP/rows"
	if [ ! -s "$PENDING" ]; then
		cp "$TMP/before" "$PENDING.part" && mv "$PENDING.part" "$PENDING" || die "could not write pending.tsv"
	fi

	log "gc start"
	(cd "$HOME" && nice -n 10 omp gc --model-calls --apply --json --agent-dir "$STAGE" > "$WORK/gc.json" 2> "$WORK/gc.err")
	gc_status=$?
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
		echo "STOP: gc exited $gc_status (see gc.err): $(grep -m1 '^- ' "$WORK/gc.err" || head -1 "$WORK/gc.err"); counts matched: $changed_total converted, all with a verified copy and the same rows"
	else
		echo "count check passed: $changed_total logs converted, $changed_total with a verified copy and the same rows (this gc changed $changed_now, reported $gc_converted)"
	fi > "$VERDICT.part" && mv "$VERDICT.part" "$VERDICT" || die "could not record the count check"
}

move_back() {
	local wsdir ws pass item
	# Folders first, transcripts last: a session is resumable only once its transcript is back, so an
	# interruption here never lets a resumed session create a new folder where the old one belongs.
	for wsdir in "$STAGE/sessions"/*/; do
		ws=$(basename "$wsdir")
		for pass in dirs files; do
			for item in "$wsdir".??* "$wsdir"*; do
				[ -e "$item" ] || continue
				if [ -d "$item" ]; then [ $pass = dirs ] || continue; else [ $pass = files ] || continue; fi
				move_no_replace "$item" "$SESSIONS/$ws/$(basename "$item")" || die "move back failed (left in staging): $item"
			done
		done
		rmdir "$wsdir"
	done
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
	[ -d "$base" ] || { skip "$name" "session folder missing"; continue; }
	if [ -n "$(lsof +D "$base" 2>/dev/null)" ] || [ -n "$(lsof "$transcript" 2>/dev/null)" ]; then skip "$name" "files open"; continue; fi
	if [ -n "$(find "$base" "$transcript" -mtime -1 -print -quit)" ]; then skip "$name" "changed in the last day"; continue; fi

	list_files "$base" "$TMP/session" || { skip "$name" "could not list its files"; continue; }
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
