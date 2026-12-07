#!/usr/bin/env bash
# サンプル PDF 4件を、使い捨ての Docker DB にダミー Embedding で取り込み、結果を検証する。
# OpenAI API・本番 DB は使わない（費用ゼロ）。
#   npm run test:ingest-local
set -euo pipefail
cd "$(dirname "$0")/../.."

NAME=case7-rag-ingestdb
PORT=${TEST_DB_PORT:-55433}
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

echo "▶ 1回目の取り込み（ダミー Embedding）"
npx tsx scripts/ingest.mts --target local --fake-embeddings data/docs

echo "▶ 2回目（変更なし → 全件スキップのはず）"
npx tsx scripts/ingest.mts --target local --fake-embeddings data/docs

echo "▶ 途中再開の再現: 2文書を未完了の状態に戻し、「実行中」のまま残った古い実行を作る"
run <<'SQL'
delete from public.documents where department_code in ('it', 'sales');
insert into public.ingestion_runs (trigger, source, status, started_at) values ('cli', 'local', 'running', now() - interval '2 hours');
SQL

echo "▶ 3回目（再開 → 未完了の2件だけ取り込み、2件スキップのはず）"
npx tsx scripts/ingest.mts --target local --fake-embeddings --concurrency 5 data/docs

echo "▶ 検証"
run <<'SQL'
\set ON_ERROR_STOP on
do $$ begin
  assert (select count(*) from public.ingestion_runs where status = 'failed' and error like '中断:%') = 1, '古い実行が中断として記録されない';
  assert (select docs_ingested from public.ingestion_runs where status = 'succeeded' order by started_at desc limit 1) = 2, '再開時に未完了の2件が取り込まれない';
  assert (select docs_skipped from public.ingestion_runs where status = 'succeeded' order by started_at desc limit 1) = 2, '再開時に完了済みの2件がスキップされない';
  assert (select docs_seen from public.ingestion_runs where status = 'succeeded' order by started_at desc limit 1) = 4, '進捗の対象件数が4でない';
end $$;
do $$ begin
  assert (select count(*) from public.documents) = 4, '文書が4件でない';
  assert (select count(*) from public.chunks) = 20, 'チャンクが20件でない';
  assert (select string_agg(department_code, ',' order by source_key) from public.documents) = 'strategy,hr,it,sales', '部署の割り当てが不正';
  assert not exists (select 1 from public.chunks c join public.documents d on d.id = c.document_id
                     where c.department_code <> d.department_code), 'チャンクと文書の部署が不一致';
  assert not exists (select 1 from public.chunks where page_start is distinct from 1 or page_end is distinct from 1), 'ページ番号が1でないチャンクがある';
  -- 定型文の文言はコードに書かない（D5-B）。各文書で1行除外したことを記録で確認し、チャンクに残っていないことは verify-ingest（C 定型文）で確認する
  assert (select count(*) from public.documents where (metadata->>'excluded_boilerplate')::int = 1) = 4, '定型文を除外していない文書がある';
  assert not exists (select 1 from public.chunks where length(content) > 800), '800文字超のチャンクがある';
  assert (select count(*) from public.documents where metadata->>'confidentiality' = '社外秘') = 4, '機密度がメタデータにない';
  assert (select count(*) from public.ingestion_runs where status = 'succeeded') = 3, '実行履歴が3件 succeeded でない';
  assert (select count(*) from public.ingestion_runs where status = 'running') = 0, '実行中のまま残った実行がある';
  assert (select docs_skipped from public.ingestion_runs where status = 'succeeded' order by started_at limit 1 offset 1) = 4, '2回目が全件スキップでない';
  assert (select count(*) from public.audit_logs where action = 'ingest') = 6, '取り込みの監査ログが6件（4+2）でない';
  assert (select count(*) from public.audit_logs where action = 'ingest_skip') = 6, 'スキップの監査ログが6件（4+2）でない';
end $$;

-- RLS: 人事ユーザーは IT 文書のチャンクそのもので検索しても人事のチャンクしか返らない（CSV 問12）
insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000b1', 'hr@example.com');
insert into public.profiles (user_id, slack_user_id, department_code) values ('00000000-0000-0000-0000-0000000000b1', 'U_HR', 'hr');
create temp table it_vec as
  select c.embedding from public.chunks c join public.documents d on d.id = c.document_id
  where d.department_code = 'it' order by c.chunk_index limit 1;
grant select on it_vec to authenticated, service_role;
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000b1', false) \gset ignored_
do $$ begin
  assert (select count(*) from public.documents) = 1, '人事ユーザーに見える文書が1件でない';
  assert not exists (select 1 from public.match_chunks((select embedding from it_vec), 20, -1) where department_code <> 'hr'),
    '人事ユーザーの検索に他部署チャンクが混入';
  assert (select count(*) from public.match_chunks((select embedding from it_vec), 20, -1)) = 5, '人事のチャンク5件が返らない';
end $$;
reset role;
set role service_role;
do $$ begin
  assert not exists (select 1 from public.match_chunks_for_slack_user('U_HR', (select embedding from it_vec), 20, -1)
                     where department_code <> 'hr'), 'Slack(人事)の検索に他部署チャンクが混入';
end $$;
\echo 'ALL LOCAL INGEST TESTS PASSED'
SQL

echo "▶ verify-ingest（読み取り専用）: 正常な状態ではすべて成功するはず"
npx tsx scripts/verify-ingest.mts --target local --expect-model fake-hash-1536 data/docs

echo "▶ verify-ingest: ページ番号を書き換えると失敗を検出するはず"
run -c "update public.chunks set page_start = 2, page_end = 2 where chunk_index = 0 and document_id = (select id from public.documents where source_key like '%doc1%')"
OUT=$(mktemp)
if npx tsx scripts/verify-ingest.mts --target local --expect-model fake-hash-1536 data/docs > "$OUT" 2>&1; then
  cat "$OUT"; rm -f "$OUT"
  echo "✗ 改ざんを検出できなかった"; exit 1
fi
grep -E "❌|結果:" "$OUT"
rm -f "$OUT"
echo 'ALL VERIFY-INGEST TESTS PASSED'
