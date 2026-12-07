#!/usr/bin/env bash
# マイグレーションを「本番の Supabase と同じ権限」で適用できるかの検証（Docker 必須）。
#
# 本番 Supabase の postgres ロールは superuser ではない。superuser で適用するローカルのテストだけでは、
# 権限の違いによる失敗（例: 0004 の permission denied to set parameter "hnsw.iterative_scan"）を見逃すため、
#   - 拡張機能は事前に作成済み（Supabase と同じ）
#   - superuser ではない 1 ロール（migrator = 本番の postgres 相当）が全マイグレーションを作成・所有
#   - マイグレーションごとに新しい接続で、begin; ... commit; で囲んで適用（本番の SQL Editor の手順と同じ）
# の条件で 0001 から順に適用し、全 DB テストと実行時の呼び出しを確認する。
#   npm run test:db:nonsuperuser
set -euo pipefail
cd "$(dirname "$0")/../.."

NAME=case7-rag-testdb-nonsuper
PORT=${TEST_DB_NONSUPER_PORT:-55437}
IMAGE=pgvector/pgvector:0.8.1-pg17
MIGRATIONS_DIR=${MIGRATIONS_DIR:-supabase/migrations}

docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" -e POSTGRES_PASSWORD=postgres -p "$PORT:5432" "$IMAGE" >/dev/null
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT
for _ in $(seq 1 60); do docker exec "$NAME" pg_isready -U postgres >/dev/null 2>&1 && break; sleep 0.5; done
sleep 1

su() { docker exec -i "$NAME" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d postgres "$@"; }
# -h 127.0.0.1 で毎回新しい TCP 接続（= 本番の SQL Editor の1回の実行と同じく、pgvector 未読み込みの接続）
mig() { docker exec -i -e PGPASSWORD=migrator "$NAME" psql -X -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -U migrator -d postgres "$@"; }

echo "▶ Supabase 互換スタブ + 事前に作成済みの拡張 + superuser ではない migrator ロール"
su < supabase/tests/local_supabase_stub.sql
su <<'SQL'
create extension if not exists vector with schema extensions;
create extension if not exists pgcrypto with schema extensions;
create role migrator login password 'migrator' nosuperuser;
grant create on database postgres to migrator;
grant usage, create on schema public to migrator;
grant usage on schema extensions, auth to migrator;
grant references, select on auth.users to migrator;
grant execute on function auth.uid() to migrator;
grant anon, authenticated, service_role to migrator;
-- Supabase は postgres ロールが作る public の表・関数・シーケンスに既定でクライアント用ロールの権限を付ける
alter default privileges for role migrator in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges for role migrator in schema public grant all on functions to anon, authenticated, service_role;
alter default privileges for role migrator in schema public grant all on sequences to anon, authenticated, service_role;
SQL
su -Atc "select 'migrator superuser = ' || rolsuper from pg_roles where rolname = 'migrator'"

for f in "$MIGRATIONS_DIR"/*.sql; do
  echo "▶ migration（migrator・新しい接続・begin/commit）: $f"
  { echo "begin;"; cat "$f"; echo "commit;"; } | mig >/dev/null
done

echo "▶ 所有者がすべて migrator であること（本番で表・関数の所有者が postgres で揃っているのと同じ）"
su -Atc "select 'table owners: ' || string_agg(distinct pg_get_userbyid(c.relowner), ',') from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r'"
su <<'SQL'
\set ON_ERROR_STOP on
do $$ begin
  assert (select bool_and(pg_get_userbyid(c.relowner) = 'migrator') from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'public' and c.relkind = 'r'), '表の所有者が migrator でない';
  assert (select bool_and(pg_get_userbyid(p.proowner) = 'migrator') from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname in ('public', 'private')), '関数の所有者が migrator でない';
  -- 検索精度の設定（部署で絞っても件数が欠けない）が維持されていること
  assert (select bool_and(array_to_string(p.proconfig, ',') like '%hnsw.iterative_scan=strict_order%') from pg_proc p
          join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname in ('match_chunks', 'match_chunks_for_slack_user')),
    '検索関数の hnsw.iterative_scan 設定が失われた';
end $$;
SQL

echo "▶ 実行時: 新しい接続の authenticated / service_role で検索関数を呼べること（SET 句が実行時に通る）"
mig -c "set role authenticated; select count(*) as n from public.match_chunks(array_fill(0.1::real, array[1536])::extensions.vector(1536), 5, -1);" >/dev/null
mig -c "set role service_role; select count(*) as n from public.match_chunks_for_slack_user('U_NONE', array_fill(0.1::real, array[1536])::extensions.vector(1536), 5, -1);" >/dev/null

for t in rls_test privileges_test ingestion_test search_test slack_test rate_limit_test; do
  echo "▶ test: $t"
  su < "supabase/tests/$t.sql"
done
echo 'ALL NON-SUPERUSER MIGRATION TESTS PASSED'
