#!/usr/bin/env bash
# フェーズ4 結合テスト: 使い捨ての Docker DB にサンプル PDF 4件をダミー Embedding で取り込み、
# 利用者を登録して、検索 → 出典付き要約（疑似 Claude）→ 監査ログまでを本番と同じ RPC・ロールで検証する。
# OpenAI / Anthropic の API・本番 DB は使わない。
#   npm run test:rag-local
set -euo pipefail
cd "$(dirname "$0")/../.."

NAME=case7-rag-ragdb
PORT=${TEST_DB_PORT:-55434}
IMAGE=pgvector/pgvector:0.8.1-pg17
export TEST_DATABASE_URL="postgres://postgres:postgres@localhost:${PORT}/postgres"

docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" -e POSTGRES_PASSWORD=postgres -p "$PORT:5432" "$IMAGE" >/dev/null
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT
for _ in $(seq 1 60); do docker exec "$NAME" pg_isready -U postgres >/dev/null 2>&1 && break; sleep 0.5; done
sleep 1

run() { docker exec -i "$NAME" psql -q -v ON_ERROR_STOP=1 -U postgres -d postgres "$@"; }
run < supabase/tests/local_supabase_stub.sql
for f in supabase/migrations/*.sql; do run < "$f"; done

echo "▶ サンプル PDF 4件をダミー Embedding で取り込み"
npx tsx scripts/ingest.mts --target local --fake-embeddings data/docs >/dev/null

echo "▶ 利用者の登録（本番では scripts/admin-users.mts。ローカルには Auth サーバーがないため SQL で同じ状態を作る）"
run <<'SQL'
insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000000b1', 'hr@example.com'),
  ('00000000-0000-0000-0000-0000000000b9', 'nobody@example.com');
insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000000b2', 'hr2@example.com'),
  ('00000000-0000-0000-0000-0000000000b3', 'hr3@example.com');
insert into public.profiles (user_id, slack_user_id, department_code) values
  ('00000000-0000-0000-0000-0000000000b1', 'U_HR', 'hr'),
  ('00000000-0000-0000-0000-0000000000b2', null, 'hr'),
  ('00000000-0000-0000-0000-0000000000b3', 'U_HR3', 'hr');
SQL

echo "▶ 検索 → 出典付き要約 → 監査ログ"
npx tsx scripts/db/rag-e2e.mts
