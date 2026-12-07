#!/usr/bin/env bash
# フェーズ5 結合テスト: 署名付きリクエスト → ACK → 応答後の処理 → 検索・回答（疑似 Claude）→ 監査ログ・会話履歴を、
# 本番と同じ RPC・ロールで検証する（疑似 Slack・ダミー Embedding）。
# OpenAI / Anthropic の API・本番 DB は使わない。
#   npm run test:slack-local
set -euo pipefail
cd "$(dirname "$0")/../.."

NAME=case7-rag-slackdb
PORT=${TEST_DB_PORT:-55435}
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
insert into public.profiles (user_id, slack_user_id, department_code) values
  ('00000000-0000-0000-0000-0000000000b1', 'U_HR', 'hr');
SQL

echo "▶ Slack イベント → ACK → 非同期処理"
npx tsx scripts/db/slack-e2e.mts
