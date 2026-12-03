#!/bin/bash
# Copy the files that `omp gc --model-calls --apply --keep-originals <dir>` kept to another machine,
# check every file's SHA-256 there, and only then delete each local file.
#
# usage: send-kept-originals-off-site.sh <keep dir> <ssh host> <remote dir>
# Set SEND_BWLIMIT=<KB/s> to cap the copy speed (rsync --bwlimit); unset or 0 means no cap.
# Each run sends into a new folder <remote dir>/<UTC time>-<pid>, so nothing on the remote is ever
# overwritten or skipped. Only files with one link are sent: a kept file with more links is still
# shared with a live log (gc was stopped between linking and swapping) and can still change.
# Exit 0: everything sent and deleted (or nothing to send). Exit 3: some files were sent, others
# were left (still shared, arrived late, or changed); rerun. Any failure prints STOP on stderr,
# deletes nothing, and exits 1 (2 for wrong usage).
set -euo pipefail

if [ $# -ne 3 ]; then
	echo "usage: $0 <keep dir> <ssh host> <remote dir>" >&2
	exit 2
fi
keep=$1 host=$2 remote=$3

stop() {
	echo "STOP: $*" >&2
	exit 1
}

if [ -n "${SEND_BWLIMIT:-}" ] && ! [[ $SEND_BWLIMIT =~ ^[0-9]+$ ]]; then
	stop "SEND_BWLIMIT must be a whole number of KB/s, got $SEND_BWLIMIT"
fi

[ -d "$keep" ] || stop "$keep is not a folder"
cd "$keep"

# The file list is newline-separated, so a name with a newline would break it.
odd=$(find . -name $'*\n*')
[ -z "$odd" ] || stop "a file name under $keep contains a newline; nothing sent"

# Counts are captured first, then converted: a failure inside $(( $(...) )) would escape set -e.
shared=$(find . -type f ! -links 1 | wc -l)
shared=$((shared))
list=$(find . -type f -links 1 | LC_ALL=C sort)
if [ -z "$list" ]; then
	if [ "$shared" -gt 0 ]; then
		echo "$shared files still shared with a live log; rerun gc, then this script"
		exit 3
	fi
	echo "nothing to send"
	exit 0
fi
count=$(wc -l <<<"$list")
count=$((count))
bytes=$(tr '\n' '\0' <<<"$list" | xargs -0 stat -f %z | awk '{s += $1} END {print s}')
dest="$remote/$(date -u +%Y%m%dT%H%M%SZ)-$$"
echo "sending $count files, $bytes bytes to $host:$dest"

# mkdir without -p on the last part: the run folder must be new.
ssh "$host" "mkdir -p $(printf %q "$remote") && mkdir $(printf %q "$dest")" ||
	stop "could not create a new folder $dest on $host"
qdest=$(printf %q "$dest")
# macOS /usr/bin/rsync (openrsync) hands the remote path to the remote shell as is, so quote it here.
# A newer rsync from PATH would quote it again, so pin the system one.
nice -n 10 /usr/bin/rsync -a ${SEND_BWLIMIT:+--bwlimit="$SEND_BWLIMIT"} --files-from=- ./ "$host:$qdest/" <<<"$list" ||
	stop "rsync to $host:$dest failed"

# Hash the same sorted list on both sides; command substitution plus pipefail makes any failure stop.
local_sums=$(tr '\n' '\0' <<<"$list" | xargs -0 shasum -a 256) || stop "local shasum failed"
remote_sums=$(tr '\n' '\0' <<<"$list" | ssh "$host" "cd $qdest && xargs -0 shasum -a 256") ||
	stop "remote shasum on $host failed"

local_lines=$(wc -l <<<"$local_sums")
remote_lines=$(wc -l <<<"$remote_sums")
local_lines=$((local_lines)) remote_lines=$((remote_lines))
if [ "$local_sums" != "$remote_sums" ] || [ "$local_lines" -ne "$count" ] || [ "$remote_lines" -ne "$count" ]; then
	echo "STOP: copy on $host:$dest does not match ($count files, $local_lines local sums, $remote_lines remote sums); $keep kept" >&2
	diff <(echo "$local_sums") <(echo "$remote_sums") | grep '^[<>]' | head -20 >&2 || true
	exit 1
fi

# Delete a verified file only if it still has one link and still has the bytes that were verified.
# shasum keeps the list order, so line i of local_sums belongs to line i of list.
deleted=0
while IFS= read -r f && IFS= read -r sum <&3; do
	links=$(stat -f %l -- "$f") || continue
	[ "$links" -eq 1 ] || continue
	now=$(shasum -a 256 -- "$f") || continue
	[ "$now" = "$sum" ] || continue
	rm -- "$f" || stop "rm $f failed (deleted so far $deleted)"
	deleted=$((deleted + 1))
done <<<"$list" 3<<<"$local_sums"
find . -mindepth 1 -depth -type d -empty -delete || stop "removing empty folders under $keep failed"

left=$(find . ! -type d | wc -l)
left=$((left))
if [ "$left" -gt 0 ]; then
	shared=$(find . -type f ! -links 1 | wc -l)
	shared=$((shared))
	echo "sent $count files, $bytes bytes to $host:$dest and deleted the unchanged ones here"
	[ "$shared" -eq 0 ] || echo "$shared files still shared with a live log; rerun gc, then this script"
	[ "$left" -eq "$shared" ] || echo "$((left - shared)) files arrived after the list or changed; rerun to send them"
	exit 3
fi
echo "done: $count files, $bytes bytes on $host:$dest"
