#!/usr/bin/env bash
# Creates deploy/.env.production on the staging server with fresh random secrets.
# Run on the server:  bash deploy/staging/make-env.sh staging.example.com [example.com]
# The optional second name serves the marketing website (website/ folder) and its www. alias.
# The secrets are made on the server and never leave it. Keep a copy of ENCRYPTION_KEY and
# BACKUP_KEY in a password manager: without them the backups cannot be read.
set -euo pipefail

DOMAIN="${1:-}"
SITE_DOMAIN="${2:-}"
if ! [[ "$DOMAIN" =~ ^[a-z0-9.-]+\.[a-z]{2,}$ ]]; then
  echo "Usage: bash deploy/staging/make-env.sh staging.example.com [example.com]" >&2; exit 1
fi
if [ -n "$SITE_DOMAIN" ] && ! [[ "$SITE_DOMAIN" =~ ^[a-z0-9.-]+\.[a-z]{2,}$ ]]; then
  echo "The website name \"$SITE_DOMAIN\" does not look like a domain." >&2; exit 1
fi
OUT="$(cd "$(dirname "$0")/.." && pwd)/.env.production"
if [ -e "$OUT" ]; then echo "$OUT already exists; not overwriting it." >&2; exit 1; fi

b64() { openssl rand -base64 "$1" | tr -d '\n'; }
hex() { openssl rand -hex "$1"; }
PG_PW="$(hex 24)"
API_PW="$(hex 24)"

umask 077
cat > "$OUT" <<ENV
# Staging settings, made by deploy/staging/make-env.sh on $(date -u +%Y-%m-%d).
DOMAIN=$DOMAIN
SITE_DOMAIN=$SITE_DOMAIN
NODE_ENV=production
PORT=3000
PUBLIC_WEB_URL=https://$DOMAIN
TZ=Asia/Karachi
LOG_FORMAT=json

POSTGRES_PASSWORD=$PG_PW
DATABASE_URL=postgres://portal_api:$API_PW@db:5432/school_portal
DATABASE_ADMIN_URL=postgres://postgres:$PG_PW@db:5432/school_portal
PORTAL_API_PASSWORD=$API_PW
DB_POOL_MAX=10

JWT_SECRET=$(b64 48)
HASH_KEY=$(b64 48)
ENCRYPTION_KEY=$(b64 32)
ENCRYPTION_KEY_VERSION=1
ENCRYPTION_KEYS_OLD=
BACKUP_KEY=$(b64 32)
BACKUP_RETENTION_DAYS=14
BACKUP_EXPECTED=true

DEV_EXPOSE_CODES=false
RATE_LIMIT_SCALE=1
RATE_LIMIT_STORE=db
MALWARE_SCANNER=clamav
CLAMAV_HOST=clamav
CLAMAV_PORT=3310
METRICS_TOKEN=$(hex 24)
CORS_EXTRA_ORIGINS=
STORAGE_DIR=./storage
ENV
echo "Wrote $OUT (readable by root only)."
