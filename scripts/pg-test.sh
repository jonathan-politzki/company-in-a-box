#!/usr/bin/env bash
# Runs the tests that exercise the foundation (queue, effects ledger, HTTP
# breaker, engine, graduation) and the real-Postgres integration tests against
# a real Postgres 16 server instead of the embedded one.
#
#   bash scripts/pg-test.sh                 start a throwaway container, test, remove it
#   bash scripts/pg-test.sh src/jobs.test.ts   only these files
#   PIVOT_PG_SERVER_URL=postgres://user:pass@host:5432/postgres bash scripts/pg-test.sh
#                                           use a server that is already running (CI does this)
#
# Each test file gets its own freshly created database, so files cannot affect
# each other and nothing is left from an earlier run. The databases are
# dropped afterwards. Exit status is 0 only if every file passed.
set -euo pipefail

cd "$(dirname "$0")/.."

DEFAULT_FILES=(
  src/core/jobs.test.ts
  src/core/effects.test.ts
  src/core/http.test.ts
  src/core/engine.test.ts
  src/company/runs/graduate.test.ts
  src/core/pg.integration.test.ts
)
if [[ $# -gt 0 ]]; then FILES=("$@"); else FILES=("${DEFAULT_FILES[@]}"); fi

IMAGE="${PIVOT_PG_IMAGE:-pgvector/pgvector:pg16}"
CONTAINER=""
SERVER_URL="${PIVOT_PG_SERVER_URL:-}"
RUN_ID="$(date +%s)_$$"
CREATED_DBS=()

# Run one statement on the server's maintenance database. Uses the pg package
# that is already installed, so no psql is needed on the host.
admin() {
  PIVOT_PG_ADMIN_URL="$SERVER_URL" PIVOT_PG_SQL="$1" node -e '
    const pg = require("pg");
    const c = new pg.Client({ connectionString: process.env.PIVOT_PG_ADMIN_URL });
    c.connect().then(() => c.query(process.env.PIVOT_PG_SQL)).then(() => c.end()).catch((e) => { console.error(e.message); process.exit(1); });
  '
}

cleanup() {
  status=$?
  if [[ -n "$CONTAINER" ]]; then
    docker rm -f -v "$CONTAINER" >/dev/null 2>&1 || true
  elif [[ -n "$SERVER_URL" ]]; then
    # A server we were lent: leave it as we found it.
    for db in "${CREATED_DBS[@]:-}"; do
      [[ -n "$db" ]] && admin "DROP DATABASE IF EXISTS \"$db\" WITH (FORCE)" >/dev/null 2>&1 || true
      [[ -n "$db" ]] && admin "DROP DATABASE IF EXISTS \"${db}_mig\" WITH (FORCE)" >/dev/null 2>&1 || true
    done
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

if [[ -z "$SERVER_URL" ]]; then
  command -v docker >/dev/null || { echo "Docker is needed (or set PIVOT_PG_SERVER_URL to a running Postgres)." >&2; exit 2; }
  docker info >/dev/null 2>&1 || { echo "Docker is installed but not running. Start it and try again." >&2; exit 2; }
  CONTAINER="pivot-pgtest-$RUN_ID"
  PASSWORD="$(node -e 'process.stdout.write(require("crypto").randomBytes(18).toString("hex"))')"
  # Port 0 on loopback: Docker picks a free port, and nothing outside this machine can reach it.
  # fsync is off because this data is thrown away; max_connections covers several helper processes with a pool each.
  docker run -d --name "$CONTAINER" \
    -e POSTGRES_PASSWORD="$PASSWORD" \
    -p 127.0.0.1:0:5432 \
    --tmpfs /var/lib/postgresql/data \
    "$IMAGE" -c fsync=off -c max_connections=200 >/dev/null
  PORT="$(docker port "$CONTAINER" 5432/tcp | head -1 | sed 's/.*://')"
  [[ -n "$PORT" ]] || { echo "Could not find the container's port." >&2; exit 2; }
  SERVER_URL="postgres://postgres:${PASSWORD}@127.0.0.1:${PORT}/postgres"
  echo "Postgres ($IMAGE) starting in container $CONTAINER on 127.0.0.1:$PORT"
fi

# Wait until the server answers a real query over TCP (the image restarts once while it initialises).
ready=0
for _ in $(seq 1 120); do
  if admin "SELECT 1" >/dev/null 2>&1; then ready=1; break; fi
  sleep 0.5
done
[[ "$ready" == 1 ]] || { echo "Postgres did not become ready in 60 seconds." >&2; [[ -n "$CONTAINER" ]] && docker logs "$CONTAINER" 2>&1 | tail -20 >&2; exit 2; }

BASE_URL="${SERVER_URL%/*}"
QUERY=""
if [[ "$SERVER_URL" == *\?* ]]; then QUERY="?${SERVER_URL#*\?}"; BASE_URL="${SERVER_URL%%\?*}"; BASE_URL="${BASE_URL%/*}"; fi

passed=()
failed=()
for file in "${FILES[@]}"; do
  [[ -f "$file" ]] || { echo "No such test file: $file" >&2; failed+=("$file (missing)"); continue; }
  name="$(basename "$file" .ts | tr -c 'a-zA-Z0-9\n' '_' | tr 'A-Z' 'a-z')"
  db="pivot_${name}_${RUN_ID}"
  db="${db:0:55}"
  admin "CREATE DATABASE \"$db\""
  CREATED_DBS+=("$db")
  echo
  echo "=== $file  (database $db)"
  if PIVOT_ENV=test PIVOT_TEST_DATABASE_URL="${BASE_URL}/${db}${QUERY}" node --import tsx --test "$file"; then
    passed+=("$file")
  else
    failed+=("$file")
  fi
done

echo
echo "=== Real Postgres: ${#passed[@]} file(s) passed, ${#failed[@]} failed"
for f in "${failed[@]:-}"; do [[ -n "$f" ]] && echo "FAILED  $f"; done
[[ ${#failed[@]} -eq 0 ]]
