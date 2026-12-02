#!/usr/bin/env bash
# Nightly database backup. Run as the iticket user from cron or a systemd timer.
# Needs PGHOST, PGPORT, PGUSER, PGDATABASE and PGPASSFILE (or ~/.pgpass) in the environment.
# Dumps hold personal and financial data: keep BACKUP_DIR private and copy it off the server.
set -euo pipefail

BACKUP_DIR="${BACKUP_DIR:-/var/backups/iticket}"
KEEP_DAYS="${KEEP_DAYS:-14}"

umask 077
mkdir -p "$BACKUP_DIR"
file="$BACKUP_DIR/${PGDATABASE:?PGDATABASE is required}-$(date +%Y%m%d-%H%M%S).dump"

pg_dump --format=custom --file="$file"
pg_restore --list "$file" > /dev/null
find "$BACKUP_DIR" -name "${PGDATABASE}-*.dump" -mtime "+$KEEP_DAYS" -delete
echo "backup ok: $file"
