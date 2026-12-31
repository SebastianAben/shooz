#!/usr/bin/env bash
# Runs on the home server, in the same folder as deploy-home-server.sh. Puts a backup back.
# Usage: restore-home-server.sh <backup.dump>
# The game keeps running until the backup is read completely. The replaced database is kept.
set -euo pipefail

file="${1:?Usage: $0 <backup.dump>}"
[[ -s "$file" ]] || { echo "No backup at $file." >&2; exit 1; }
file="$(cd "$(dirname "$file")" && pwd)/$(basename "$file")"
cd "${DEPLOY_DIR:-.}"
compose() { docker compose --env-file .env.server -f docker-compose.server.yml "$@"; }
in_db() { compose exec -T db sh -c "$1" sh "${@:2}"; }

now="$(date -u +%Y%m%d_%H%M%S)"
new="restore_$now"
old="replaced_$now"
compose up --detach --wait db
in_db 'createdb -U "$POSTGRES_USER" "$1"' "$new"
if ! in_db 'pg_restore --no-owner --exit-on-error -U "$POSTGRES_USER" -d "$1"' "$new" < "$file" \
  || ! in_db 'psql -U "$POSTGRES_USER" -d "$1" -Atc "select count(*) || '"' players, '"' || (select count(*) from matches) || '"' matches'"' from players"' "$new"; then
  in_db 'dropdb -U "$POSTGRES_USER" "$1"' "$new"
  echo "This backup cannot be used. Nothing was changed." >&2
  exit 1
fi

compose stop app backup
in_db 'psql -U "$POSTGRES_USER" -d postgres -v ON_ERROR_STOP=1 --single-transaction --quiet \
  -c "alter database \"$POSTGRES_DB\" rename to \"$2\"" -c "alter database \"$1\" rename to \"$POSTGRES_DB\""' "$new" "$old"
compose up --detach --wait --wait-timeout 120 app backup
echo "Done. The database from before is still there as $old. When you are sure, remove it with dropdb."
