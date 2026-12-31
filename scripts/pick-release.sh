#!/usr/bin/env bash
# Prints the image that the players get. Both sites keep a releases.log of every version that ran well
# (written by deploy-home-server.sh), and only a version from there can be chosen.
# Usage: TEST_DIR=... DEPLOY_DIR=... pick-release.sh [commit | back]
#   nothing: what is on the test site now    commit: an earlier one from there    back: the one before, for players
set -euo pipefail

wanted="${1:-}"
[[ -d "${TEST_DIR:-}" && -d "${DEPLOY_DIR:-}" ]] || { echo "Set the variables SHOOZ_TEST_DIR and SHOOZ_MAIN_DIR first." >&2; exit 1; }
versions() { if [[ -f "$1/releases.log" ]]; then cut -d' ' -f2 "$1/releases.log"; fi; }

if [[ "$wanted" == back ]]; then
  now="$(versions "$DEPLOY_DIR" | tail -1)"
  image="$(versions "$DEPLOY_DIR" | { grep -vxF -- "$now" || true; } | tail -1)"
elif [[ -z "$wanted" ]]; then
  image="$(versions "$TEST_DIR" | tail -1)"
elif [[ "$wanted" =~ ^[0-9a-f]{7,40}$ ]]; then
  image="$(versions "$TEST_DIR" | { grep -F -- ":sha-$wanted" || true; } | tail -1)"
else
  echo "Not a commit: $wanted" >&2
  exit 1
fi
[[ -n "$image" ]] || { echo "No such version: only one that has already run there can be chosen." >&2; exit 1; }
echo "$image"
