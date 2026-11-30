#!/usr/bin/env bash
# Back up Pivot's database to a timestamped, compressed file that only you can read.
#
#   bash scripts/backup.sh                 uses DATABASE_URL from the environment, or from .env
#   bash scripts/backup.sh /var/backups    writes there instead of data/backups (git-ignored)
#   PIVOT_BACKUP_VIA=compose bash scripts/backup.sh
#                                          dumps the compose stack's Postgres from inside its
#                                          container (no pg_dump or open port needed on the host)
#   PIVOT_BACKUP_KEEP_DAYS=14              also deletes backups older than this many days
#
# The file holds contacts and replies (personal data). Keep it off shared
# disks, and encrypt it before it leaves the machine, e.g.
#   age -r <your public key> -o backup.dump.age backup.dump
#
# RESTORE (into an EMPTY database; stop the API, public edge and workers first):
#   createdb -d "$ADMIN_URL" pivot_restored                      # or: CREATE DATABASE pivot_restored
#   pg_restore --no-owner --no-acl --exit-on-error -d "postgres://.../pivot_restored" data/backups/pivot-<time>.dump
# With the compose stack:
#   docker compose stop api public worker
#   docker compose exec -T postgres psql -U pivot -d postgres -c 'CREATE DATABASE pivot_restored'
#   docker compose exec -T postgres pg_restore --no-owner --no-acl --exit-on-error -U pivot -d pivot_restored < data/backups/pivot-<time>.dump
#   then check it (psql ... -c 'SELECT COUNT(*) FROM tests'), and swap names:
#   docker compose exec -T postgres psql -U pivot -d postgres -c 'ALTER DATABASE pivot RENAME TO pivot_old' -c 'ALTER DATABASE pivot_restored RENAME TO pivot'
#   docker compose up -d
# Then start Pivot: it applies any migrations newer than the backup.
#
# THE EMBEDDED DATABASE (no DATABASE_URL): it is a directory, data/pg, held
# open by the one running process. Copying it while Pivot runs gives a broken
# copy. STOP PIVOT FIRST, then run this script: it archives the directory.
# Restore by stopping Pivot and unpacking the archive in place of data/pg:
#   mv data/pg data/pg.old && tar -xzf data/backups/pivot-embedded-<time>.tar.gz -C data
set -euo pipefail

cd "$(dirname "$0")/.."
umask 077

trap 'rm -f "${OUT_DIR:-.}"/*.partial 2>/dev/null || true' EXIT

OUT_DIR="${1:-${PIVOT_BACKUP_DIR:-data/backups}}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$OUT_DIR"
chmod 700 "$OUT_DIR"

# Read one variable from .env without running the file or printing anything.
from_env_file() {
  [[ -f .env ]] || return 0
  grep -E "^$1=" .env | tail -1 | cut -d= -f2- | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/"
}

finish() {
  local file="$1"
  chmod 600 "$file"
  [[ -s "$file" ]] || { echo "The backup is empty: $file" >&2; rm -f "$file"; exit 1; }
  if [[ -n "${PIVOT_BACKUP_KEEP_DAYS:-}" ]]; then
    find "$OUT_DIR" -maxdepth 1 -type f \( -name 'pivot-*.dump' -o -name 'pivot-embedded-*.tar.gz' \) -mtime "+${PIVOT_BACKUP_KEEP_DAYS}" -delete
  fi
  echo "Backup written: $file ($(du -h "$file" | cut -f1)). Readable by you only. It contains personal data."
}

if [[ "${PIVOT_BACKUP_VIA:-}" == "compose" ]]; then
  FILE="$OUT_DIR/pivot-$STAMP.dump"
  # Custom format is compressed and restores with pg_restore. Written to a
  # temporary name first, so a failed dump never looks like a backup.
  docker compose exec -T postgres pg_dump -U pivot -d pivot --format=custom --compress=6 --no-owner --no-acl > "$FILE.partial"
  mv "$FILE.partial" "$FILE"
  finish "$FILE"
  exit 0
fi

URL="${DATABASE_URL:-$(from_env_file DATABASE_URL)}"

if [[ -n "$URL" ]]; then
  command -v pg_dump >/dev/null || { echo "pg_dump is not installed. Install the Postgres 16 client tools, or use PIVOT_BACKUP_VIA=compose." >&2; exit 2; }
  FILE="$OUT_DIR/pivot-$STAMP.dump"
  # The connection goes in through the environment (PGHOST, PGPASSWORD, ...),
  # not the command line, so the password never shows in `ps`.
  PIVOT_BACKUP_URL="$URL" node -e '
    const u = new URL(process.env.PIVOT_BACKUP_URL);
    const env = { ...process.env, PGHOST: decodeURIComponent(u.hostname), PGPORT: u.port || "5432", PGUSER: decodeURIComponent(u.username), PGPASSWORD: decodeURIComponent(u.password), PGDATABASE: decodeURIComponent(u.pathname.slice(1)) || "postgres" };
    for (const [k, v] of u.searchParams) if (/^(sslmode|sslrootcert|sslcert|sslkey|options)$/.test(k)) env["PG" + k.toUpperCase()] = v;
    delete env.PIVOT_BACKUP_URL;
    const r = require("child_process").spawnSync("pg_dump", process.argv.slice(1), { stdio: "inherit", env });
    process.exit(r.status ?? 1);
  ' -- --format=custom --compress=6 --no-owner --no-acl --file "$FILE.partial"
  mv "$FILE.partial" "$FILE"
  # A dump that cannot be listed is not a backup.
  pg_restore --list "$FILE" >/dev/null
  finish "$FILE"
  exit 0
fi

# No server: the embedded database, a directory that must not be in use.
DATA_DIR="${PIVOT_DATA_DIR:-$(from_env_file PIVOT_DATA_DIR)}"
DATA_DIR="${DATA_DIR:-data}"
[[ -d "$DATA_DIR/pg" ]] || { echo "No DATABASE_URL is set and there is no embedded database at $DATA_DIR/pg. Nothing to back up." >&2; exit 2; }
if [[ -f "$DATA_DIR/pg/postmaster.pid" ]] || pgrep -f "src/cli.ts (serve|api|worker|public)" >/dev/null 2>&1; then
  echo "Pivot looks like it is running. The embedded database can only be copied while Pivot is stopped: stop it, then run this again." >&2
  exit 3
fi
FILE="$OUT_DIR/pivot-embedded-$STAMP.tar.gz"
tar -czf "$FILE.partial" -C "$DATA_DIR" pg
mv "$FILE.partial" "$FILE"
finish "$FILE"
