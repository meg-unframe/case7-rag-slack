#!/usr/bin/env bash
# マイグレーションと RLS を使い捨ての pgvector コンテナで検証する（Docker 必須）。
#   npm run test:db
set -euo pipefail
cd "$(dirname "$0")/../.."

NAME=case7-rag-testdb
PORT=${TEST_DB_PORT:-55432}
IMAGE=pgvector/pgvector:0.8.1-pg17

docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" -e POSTGRES_PASSWORD=postgres -p "$PORT:5432" "$IMAGE" >/dev/null
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT

for _ in $(seq 1 60); do
  docker exec "$NAME" pg_isready -U postgres >/dev/null 2>&1 && break
  sleep 0.5
done
sleep 1

run() { docker exec -i "$NAME" psql -q -v ON_ERROR_STOP=1 -U postgres -d postgres "$@"; }

echo "▶ Supabase 互換スタブ"
run < supabase/tests/local_supabase_stub.sql
for f in "${MIGRATIONS_DIR:-supabase/migrations}"/*.sql; do
  echo "▶ migration: $f"
  run < "$f"
done
for t in rls_test privileges_test ingestion_test search_test slack_test rate_limit_test; do
  echo "▶ test: $t"
  run < "supabase/tests/$t.sql"
done
