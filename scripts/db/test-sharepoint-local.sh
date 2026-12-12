#!/usr/bin/env bash
# SharePoint 差分取り込み + Cron の受け口を、使い捨ての Docker DB・疑似 Graph・ダミー Embedding で検証する。
# Microsoft・OpenAI・本番 DB には接続しない（費用ゼロ）。
#   npm run test:sharepoint-local
set -euo pipefail
cd "$(dirname "$0")/../.."

NAME=case7-rag-spdb
PORT=${TEST_DB_PORT:-55437}
IMAGE=pgvector/pgvector:0.8.1-pg17
export TEST_DATABASE_URL="postgres://postgres:postgres@localhost:${PORT}/postgres"

docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" -e POSTGRES_PASSWORD=postgres -p "$PORT:5432" "$IMAGE" >/dev/null
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT
for _ in $(seq 1 60); do docker exec "$NAME" pg_isready -U postgres >/dev/null 2>&1 && break; sleep 0.5; done
sleep 1

run() { docker exec -i "$NAME" psql -q -v ON_ERROR_STOP=1 -U postgres -d postgres "$@"; }
run < supabase/tests/local_supabase_stub.sql >/dev/null
for f in supabase/migrations/*.sql; do run < "$f" >/dev/null; done

npx tsx scripts/db/sharepoint-e2e.mts
