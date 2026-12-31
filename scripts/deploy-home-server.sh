#!/usr/bin/env bash
# Runs on the home server, in the folder with docker-compose.server.yml and .env.server.
# Usage: deploy-home-server.sh [image]
set -euo pipefail

cd "${DEPLOY_DIR:-.}"
[[ -f .env.server ]] || { echo "No .env.server in $PWD. See .env.server.example." >&2; exit 1; }
if [[ $# -gt 0 ]]; then export SHOOZ_IMAGE="$1"; fi

compose() { docker compose --env-file .env.server -f docker-compose.server.yml "$@"; }

mkdir -p backups
compose config --quiet
# An image that was built on this machine is not in the registry.
docker image inspect "${SHOOZ_IMAGE:-none}" > /dev/null 2>&1 || compose pull --quiet

# A migration can change data, so there is always a copy from just before it.
if [[ -n "$(compose ps --status running --quiet db)" ]]; then
  copy="backups/before-deploy-$(date -u +%Y%m%d-%H%M%S).dump"
  compose exec -T db sh -c 'pg_dump --format=custom -U "$POSTGRES_USER" "$POSTGRES_DB"' > "$copy.part"
  mv "$copy.part" "$copy"
  echo "Backup: $copy"
fi

# On its own first: when a migration fails, the version that runs now keeps running.
if ! compose run --rm migrate; then
  echo "The migration failed. Nothing was replaced." >&2
  exit 1
fi

# --wait: the health check asks /api/health, which asks the database.
if ! compose up --detach --remove-orphans --wait --wait-timeout 120 app backup; then
  compose logs --tail 60 migrate app >&2
  echo "The new version did not become healthy. To go back: $0 <the image before this one>" >&2
  exit 1
fi
compose ps
