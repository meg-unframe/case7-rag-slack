#!/usr/bin/env bash
# フェーズ6 精度検証（ローカル）: 使い捨ての Docker DB にサンプル PDF 4件を取り込み、部署別のテスト利用者を登録して
# scripts/eval.mts を実行する。既定はダミー Embedding・疑似 Claude（外部 API なし）。
#   npm run eval:local
#   段階B（要承認）: EVAL_EMBEDDER=openai npm run eval:local -- --embedder openai --claude real --confirm-api
set -euo pipefail
cd "$(dirname "$0")/../.."

NAME=case7-rag-evaldb
PORT=${TEST_DB_PORT:-55436}
IMAGE=pgvector/pgvector:0.8.1-pg17
export TEST_DATABASE_URL="postgres://postgres:postgres@localhost:${PORT}/postgres"
EMBEDDER=${EVAL_EMBEDDER:-fake}

docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" -e POSTGRES_PASSWORD=postgres -p "$PORT:5432" "$IMAGE" >/dev/null
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT
for _ in $(seq 1 60); do docker exec "$NAME" pg_isready -U postgres >/dev/null 2>&1 && break; sleep 0.5; done
sleep 1

run() { docker exec -i "$NAME" psql -q -v ON_ERROR_STOP=1 -U postgres -d postgres "$@"; }
run < supabase/tests/local_supabase_stub.sql
for f in supabase/migrations/*.sql; do run < "$f"; done

echo "▶ サンプル PDF 4件を取り込み（Embedding: ${EMBEDDER}）"
if [ "$EMBEDDER" = "openai" ]; then
  npx tsx --env-file-if-exists=.env.local scripts/ingest.mts --target local data/docs >/dev/null
else
  npx tsx scripts/ingest.mts --target local --fake-embeddings data/docs >/dev/null
fi

echo "▶ 部署別のテスト利用者（架空）を登録"
run <<'SQL'
insert into auth.users (id, email)
select ('00000000-0000-0000-0000-0000000e000' || i)::uuid, 'eval-' || d || '@example.com'
from unnest(array['strategy','operations','it','hr','sales','administration']) with ordinality as t(d, i);
insert into public.profiles (user_id, slack_user_id, department_code)
select ('00000000-0000-0000-0000-0000000e000' || i)::uuid, 'U_EVAL_' || upper(d), d
from unnest(array['strategy','operations','it','hr','sales','administration']) with ordinality as t(d, i);
insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000e0099', 'eval-unregistered@example.com');
SQL

echo "▶ 精度検証"
npx tsx --env-file-if-exists=.env.local scripts/eval.mts --target local "$@"
