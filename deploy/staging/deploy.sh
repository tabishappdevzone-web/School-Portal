#!/usr/bin/env bash
# Sends the committed code (HEAD) to the staging server and rebuilds/restarts the stack.
# Run from the repository root on your own computer (Git Bash on Windows):
#   bash deploy/staging/deploy.sh root@203.0.113.10
# Only committed files are sent (git archive); deploy/.env.production on the server is kept.
# Database migrations run on every deploy; demo data is seeded only when --seed is given.
set -euo pipefail

HOST="${1:-}"; SEED="${2:-}"
if [ -z "$HOST" ]; then echo "Usage: bash deploy/staging/deploy.sh root@SERVER_IP [--seed]" >&2; exit 1; fi
cd "$(git rev-parse --show-toplevel)"
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "Note: you have uncommitted changes; only the last commit ($(git rev-parse --short HEAD)) is deployed."
fi

echo "Sending $(git rev-parse --short HEAD) to $HOST ..."
git archive --format=tar HEAD | ssh "$HOST" 'mkdir -p /opt/school-portal && tar -x -C /opt/school-portal'

ssh "$HOST" SEED="$SEED" 'bash -s' <<'REMOTE'
set -euo pipefail
cd /opt/school-portal/deploy
test -f .env.production || { echo "deploy/.env.production is missing on the server (run deploy/staging/make-env.sh)." >&2; exit 1; }
C="docker compose -f docker-compose.prod.yml -f docker-compose.staging.yml --env-file .env.production"
$C build
$C up -d db
$C run --rm migrate
if [ "$SEED" = "--seed" ]; then $C run --rm seed; fi
$C up -d --remove-orphans
$C ps
REMOTE
echo "Done."
