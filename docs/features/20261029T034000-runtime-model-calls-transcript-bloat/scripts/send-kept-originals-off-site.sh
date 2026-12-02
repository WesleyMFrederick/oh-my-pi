#!/bin/bash
# Copy the folder that `omp gc --model-calls --apply --keep-originals <dir>` filled to another
# machine, check every file's SHA-256 there, and only then delete the local folder.
#
# usage: send-kept-originals-off-site.sh <keep dir> <ssh host> <remote dir>
# Any failure prints STOP on stderr, keeps the local folder, and exits nonzero.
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

[ -d "$keep" ] || stop "$keep is not a folder"

# The file list is newline-separated, so a name with a newline would break it.
odd=$(find "$keep" -name $'*\n*')
[ -z "$odd" ] || stop "a file name under $keep contains a newline; nothing sent"

list=$(cd "$keep" && find . -type f | LC_ALL=C sort)
if [ -z "$list" ]; then
	echo "nothing to send"
	exit 0
fi
count=$(($(wc -l <<<"$list")))
bytes=$(cd "$keep" && tr '\n' '\0' <<<"$list" | xargs -0 stat -f %z | awk '{s += $1} END {print s}')
echo "sending $count files, $bytes bytes to $host:$remote"

qremote=$(printf %q "$remote")
ssh "$host" "mkdir -p $qremote" || stop "could not create $remote on $host"
# macOS /usr/bin/rsync (openrsync) hands the remote path to the remote shell as is, so quote it here.
# A newer rsync from PATH would quote it again, so pin the system one.
nice -n 10 /usr/bin/rsync -a --partial "$keep/" "$host:$qremote/" || stop "rsync to $host:$remote failed"

# Hash the same sorted list on both sides; command substitution plus pipefail makes any failure stop.
local_sums=$(cd "$keep" && tr '\n' '\0' <<<"$list" | xargs -0 shasum -a 256) ||
	stop "local shasum failed"
remote_sums=$(tr '\n' '\0' <<<"$list" | ssh "$host" "cd $qremote && xargs -0 shasum -a 256") ||
	stop "remote shasum on $host failed"

local_lines=$(($(wc -l <<<"$local_sums")))
remote_lines=$(($(wc -l <<<"$remote_sums")))
if [ "$local_sums" != "$remote_sums" ] || [ "$local_lines" -ne "$count" ] || [ "$remote_lines" -ne "$count" ]; then
	echo "STOP: copy on $host:$remote does not match ($count files, $local_lines local sums, $remote_lines remote sums); $keep kept" >&2
	diff <(echo "$local_sums") <(echo "$remote_sums") | grep '^[<>]' | head -20 >&2 || true
	exit 1
fi

# Delete only the verified files: gc may have linked new ones in after the list was taken.
(cd "$keep" && tr '\n' '\0' <<<"$list" | xargs -0 rm --) || stop "deleting the sent files failed"
find "$keep" -depth -type d -empty -delete || stop "removing empty folders under $keep failed"
if [ -d "$keep" ]; then
	left=$(($(find "$keep" ! -type d | wc -l)))
	echo "sent $count files, $bytes bytes to $host:$remote and deleted them here"
	echo "$left files arrived after the list; rerun to send them"
	exit 3
fi
echo "done: $count files, $bytes bytes on $host:$remote"
