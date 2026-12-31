#!/usr/bin/env bash
# Sends main and its whole history to the public repository, without the questions and answers.
# Usage: scripts/public-copy/publish.sh [--check]     --check stops before sending.
#
# The same commits always give the same result, so each time only the new ones are sent. After a
# change in hidden.txt the old history changes too and the push is refused: that needs the owner.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(git -C "$here" rev-parse --show-toplevel)"
public="${PUBLIC_REPOSITORY:-https://github.com/SebastianAben/shooz.git}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

git clone --quiet --bare --single-branch --branch main --no-tags "file://$repo" "$work/copy.git"
cd "$work/copy.git"
export HIDDEN="$here/hidden.txt"
FILTER_BRANCH_SQUELCH_WARNING=1 git filter-branch -d "$work/filter" --prune-empty \
  --index-filter 'git rm -r -q --cached --ignore-unmatch --pathspec-from-file="$HIDDEN"' -- main > "$work/log" 2>&1 \
  || { cat "$work/log" >&2; exit 1; }

left="$(git log --oneline main -- $(cat "$HIDDEN"))"
[[ -z "$left" ]] || { echo "A hidden file is still there: $left" >&2; exit 1; }
node "$here/find-answers.mjs" "$work/copy.git" main "$repo" \
  || { echo "Nothing was sent. Hide these files or take the questions out of them." >&2; exit 1; }

echo "$(git rev-list --count main) commits, newest $(git log -1 --format='%h %s' main)"
if [[ "${1:-}" == "--check" ]]; then exit 0; fi
git push "$public" main:main
