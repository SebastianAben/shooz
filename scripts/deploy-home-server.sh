#!/usr/bin/env bash
# Runs on the home server, in the folder with docker-compose.server.yml and .env.server.
# Usage: deploy-home-server.sh [image]     Without an image: the one in .env.server.
set -euo pipefail
# Backups hold accounts, so only this user may read them.
umask 077

cd "${DEPLOY_DIR:-.}"
[[ -f .env.server ]] || { echo "No .env.server in $PWD. See .env.server.example." >&2; exit 1; }
setting() { sed -n "s/^$1=//p" .env.server | tail -1; }
compose() { docker compose --env-file .env.server -f docker-compose.server.yml "$@"; }

before="$(setting SHOOZ_IMAGE)"
export SHOOZ_IMAGE="${1:-$before}"
backups="$(setting BACKUP_DIR)"
backups="${backups:-./backups}"
mkdir -p "$backups"
chmod 700 "$backups"
compose config --quiet
# An image that was built on this machine is not in the registry.
docker image inspect "$SHOOZ_IMAGE" > /dev/null 2>&1 || compose pull --quiet

# A migration can change data, so there is always a copy from just before it, also when everything
# was stopped. No copy, no release.
compose up --detach --wait db
copy="$backups/before-deploy-$(date -u +%Y%m%d-%H%M%S).dump"
compose exec -T db sh -c 'pg_dump --format=custom -U "$POSTGRES_USER" "$POSTGRES_DB"' > "$copy.part"
mv "$copy.part" "$copy"
echo "Backup: $copy"
find "$backups" -name 'before-deploy-*.dump' -mtime +90 -delete

# On its own first: when a migration fails, the version that runs now keeps running.
if ! compose run --rm migrate; then
  echo "The migration failed. Nothing was replaced." >&2
  exit 1
fi

# --wait: the health check asks /api/health, which asks the database.
if ! compose up --detach --remove-orphans --wait --wait-timeout 120 app backup; then
  compose logs --tail 60 migrate app >&2
  echo "The new version did not become healthy. To go back to $before: $0" >&2
  exit 1
fi

# From now on every command here uses this version, also a restart or a restore.
{ sed '/^SHOOZ_IMAGE=/d' .env.server; echo "SHOOZ_IMAGE=$SHOOZ_IMAGE"; } > .env.server.new
mv .env.server.new .env.server
compose ps
if [[ "$before" != "$SHOOZ_IMAGE" ]]; then echo "The version before this one: $before"; fi
