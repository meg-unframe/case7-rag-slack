-- =====================================================================
-- 0004: 検索（フェーズ4）
--   - 検索関数が出典（文書名・見出し・ページ）とメタデータを返し、部署・作成年・客先で絞り込めるようにする
--   - 検索と監査ログの保存を1トランザクションで行う RPC
--       Web  : search_and_log                 （security invoker = 部署別 RLS がそのまま効く）
--       Slack: search_and_log_for_slack_user  （service_role 専用、部署は slack_user_id から DB が決める）
--     監査ログを保存できなければ RPC 全体が失敗し、検索結果も返らない
--   - 回答の監査ログ: log_answer（service_role 専用、利用者情報は検索ログから複写し呼び出し側から受け取らない）
--
-- 既存の権限は緩和しない: anon は何も実行できない / authenticated は自部署のみ / 監査ログへの直接書き込み不可
-- =====================================================================

-- ---------------------------------------------------------------------
-- pgvector をこの接続で読み込む。hnsw.* の設定を関数の SET 句で使うため。
-- 未読み込みだと、管理者権限のない postgres（Supabase）では permission denied になる。
-- （2026-12-06 本番適用時に発生。0001 は vector 列を持つ表を先に作るため読み込み済みで影響なし）
-- ---------------------------------------------------------------------
select extensions.vector_dims('[1]'::extensions.vector) as pgvector_loaded;

-- ---------------------------------------------------------------------
-- 内部関数用スキーマ（PostgREST に公開しない = API から直接呼べない）
-- ---------------------------------------------------------------------
create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to authenticated, service_role;

-- ---------------------------------------------------------------------
-- 検索関数の作り直し（戻り値の列が変わるため drop → create、権限も再付与）
-- ---------------------------------------------------------------------
drop function public.match_chunks(extensions.vector, int, real);
drop function public.match_chunks_for_slack_user(text, extensions.vector, int, real);

-- Web（ログインユーザー）用: security invoker なので部署別 RLS がそのまま効く。
-- filter_department は RLS で見える範囲をさらに絞るだけで、他部署を見えるようにはしない。
create function public.match_chunks(
  query_embedding     extensions.vector(1536),
  match_count         int  default 5,
  match_threshold     real default 0.0,
  filter_department   text default null,
  filter_created_year text default null,
  filter_customer     text default null
)
returns table (
  chunk_id        uuid,
  document_id     uuid,
  document_title  text,
  department_code text,
  section_title   text,
  content         text,
  source_key      text,
  source_type     text,
  source_url      text,
  page_start      int,
  page_end        int,
  customer        text,
  created_year    text,
  confidentiality text,
  similarity      real
)
language sql stable security invoker
set search_path = ''
set hnsw.iterative_scan = strict_order
as $$
  select c.id, d.id, d.title, c.department_code, c.section_title, c.content,
         d.source_key, d.source_type, d.source_url, c.page_start, c.page_end,
         d.metadata->>'customer', d.metadata->>'created_year', d.metadata->>'confidentiality',
         (1 - (c.embedding operator(extensions.<=>) query_embedding))::real
  from public.chunks c
  join public.documents d on d.id = c.document_id
  where 1 - (c.embedding operator(extensions.<=>) query_embedding) >= match_threshold
    and (filter_department   is null or c.department_code = filter_department)
    and (filter_created_year is null or d.metadata->>'created_year' = filter_created_year)
    and (filter_customer     is null or d.metadata->>'customer' = filter_customer)
  order by c.embedding operator(extensions.<=>) query_embedding
  limit least(greatest(match_count, 1), 50)
$$;

-- Slack 用: service_role 専用。部署は slack_user_id から profiles を引いて決める（未登録は0件）。
create function public.match_chunks_for_slack_user(
  p_slack_user_id     text,
  query_embedding     extensions.vector(1536),
  match_count         int  default 5,
  match_threshold     real default 0.0,
  filter_department   text default null,
  filter_created_year text default null,
  filter_customer     text default null
)
returns table (
  chunk_id        uuid,
  document_id     uuid,
  document_title  text,
  department_code text,
  section_title   text,
  content         text,
  source_key      text,
  source_type     text,
  source_url      text,
  page_start      int,
  page_end        int,
  customer        text,
  created_year    text,
  confidentiality text,
  similarity      real
)
language sql stable security definer
set search_path = ''
set hnsw.iterative_scan = strict_order
as $$
  with me as (
    select p.department_code from public.profiles p where p.slack_user_id = p_slack_user_id
  )
  select c.id, d.id, d.title, c.department_code, c.section_title, c.content,
         d.source_key, d.source_type, d.source_url, c.page_start, c.page_end,
         d.metadata->>'customer', d.metadata->>'created_year', d.metadata->>'confidentiality',
         (1 - (c.embedding operator(extensions.<=>) query_embedding))::real
  from public.chunks c
  join public.documents d on d.id = c.document_id
  join me on me.department_code = c.department_code
  where 1 - (c.embedding operator(extensions.<=>) query_embedding) >= match_threshold
    and (filter_department   is null or c.department_code = filter_department)
    and (filter_created_year is null or d.metadata->>'created_year' = filter_created_year)
    and (filter_customer     is null or d.metadata->>'customer' = filter_customer)
  order by c.embedding operator(extensions.<=>) query_embedding
  limit least(greatest(match_count, 1), 50)
$$;

revoke execute on function public.match_chunks(extensions.vector, int, real, text, text, text) from public, anon;
grant  execute on function public.match_chunks(extensions.vector, int, real, text, text, text) to authenticated, service_role;
revoke execute on function public.match_chunks_for_slack_user(text, extensions.vector, int, real, text, text, text) from public, anon, authenticated;
grant  execute on function public.match_chunks_for_slack_user(text, extensions.vector, int, real, text, text, text) to service_role;

-- ---------------------------------------------------------------------
-- Web 検索の監査ログ書き込み（内部関数）
--   利用者・部署は auth.uid() から決め、呼び出し側からは受け取らない（なりすまし防止）。
--   private スキーマなので API からは呼べず、search_and_log の中からだけ使われる。
-- ---------------------------------------------------------------------
create function private.log_web_search(
  p_action         text,
  p_query          text,
  p_chunk_ids      uuid[],
  p_document_ids   uuid[],
  p_top_similarity real,
  p_metadata       jsonb
)
returns bigint
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_uid  uuid := auth.uid();
  v_prof record;
  v_id   bigint;
begin
  if v_uid is null then
    raise exception 'log_web_search: 未ログイン' using errcode = '42501';
  end if;
  if p_action not in ('search', 'access_denied') then
    raise exception 'log_web_search: 不正な action %', p_action;
  end if;
  select p.id, p.department_code into v_prof from public.profiles p where p.user_id = v_uid;
  insert into public.audit_logs
    (channel, action, profile_id, user_id, department_code, query, chunk_ids, document_ids, top_similarity, metadata)
  values
    ('web', p_action, v_prof.id, v_uid, v_prof.department_code, p_query,
     coalesce(p_chunk_ids, '{}'), coalesce(p_document_ids, '{}'), p_top_similarity, coalesce(p_metadata, '{}'))
  returning id into v_id;
  return v_id;
end $$;

revoke execute on function private.log_web_search(text, text, uuid[], uuid[], real, jsonb) from public, anon;
grant  execute on function private.log_web_search(text, text, uuid[], uuid[], real, jsonb) to authenticated;

-- ---------------------------------------------------------------------
-- Web: 検索 + 監査ログを1トランザクションで
--   返り値: {"status": "ok"|"access_denied", "log_id": <audit_logs.id>, "results": [...]}
-- ---------------------------------------------------------------------
create function public.search_and_log(
  p_query               text,
  p_query_embedding     extensions.vector(1536),
  p_match_count         int  default 5,
  p_match_threshold     real default 0.0,
  p_filter_department   text default null,
  p_filter_created_year text default null,
  p_filter_customer     text default null
)
returns jsonb
language plpgsql volatile security invoker
set search_path = ''
as $$
declare
  v_dept    text;
  v_hits    jsonb;
  v_log_id  bigint;
  v_filters jsonb := jsonb_strip_nulls(jsonb_build_object(
    'department', p_filter_department, 'created_year', p_filter_created_year, 'customer', p_filter_customer));
  v_meta    jsonb := jsonb_build_object('filters', v_filters, 'match_count', p_match_count, 'match_threshold', p_match_threshold);
begin
  if auth.uid() is null then
    raise exception 'search_and_log: 未ログイン' using errcode = '42501';
  end if;

  -- 部署が登録されていない利用者は検索させない（記録だけ残す）
  v_dept := public.current_department();
  if v_dept is null then
    v_log_id := private.log_web_search('access_denied', p_query, '{}', '{}', null, v_meta || '{"reason": "部署未登録"}');
    return jsonb_build_object('status', 'access_denied', 'log_id', v_log_id, 'results', '[]'::jsonb);
  end if;

  select coalesce(jsonb_agg(to_jsonb(m) order by m.similarity desc), '[]'::jsonb)
    into v_hits
  from public.match_chunks(p_query_embedding, p_match_count, p_match_threshold,
                           p_filter_department, p_filter_created_year, p_filter_customer) m;

  v_log_id := private.log_web_search(
    'search', p_query,
    array(select (h->>'chunk_id')::uuid from jsonb_array_elements(v_hits) h),
    array(select distinct (h->>'document_id')::uuid from jsonb_array_elements(v_hits) h),
    (select max((h->>'similarity')::real) from jsonb_array_elements(v_hits) h),
    v_meta);

  return jsonb_build_object('status', 'ok', 'log_id', v_log_id, 'results', v_hits);
end $$;

revoke execute on function public.search_and_log(text, extensions.vector, int, real, text, text, text) from public, anon, service_role;
grant  execute on function public.search_and_log(text, extensions.vector, int, real, text, text, text) to authenticated;

-- ---------------------------------------------------------------------
-- Slack: 検索 + 監査ログを1トランザクションで（service_role 専用）
-- ---------------------------------------------------------------------
create function public.search_and_log_for_slack_user(
  p_slack_user_id       text,
  p_query               text,
  p_query_embedding     extensions.vector(1536),
  p_match_count         int  default 5,
  p_match_threshold     real default 0.0,
  p_filter_department   text default null,
  p_filter_created_year text default null,
  p_filter_customer     text default null
)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_prof    record;
  v_hits    jsonb;
  v_log_id  bigint;
  v_filters jsonb := jsonb_strip_nulls(jsonb_build_object(
    'department', p_filter_department, 'created_year', p_filter_created_year, 'customer', p_filter_customer));
  v_meta    jsonb := jsonb_build_object('filters', v_filters, 'match_count', p_match_count, 'match_threshold', p_match_threshold);
begin
  select p.id, p.user_id, p.department_code into v_prof from public.profiles p where p.slack_user_id = p_slack_user_id;
  if not found then
    insert into public.audit_logs (channel, action, slack_user_id, query, metadata)
    values ('slack', 'access_denied', p_slack_user_id, p_query, v_meta || '{"reason": "Slack ユーザー未登録"}')
    returning id into v_log_id;
    return jsonb_build_object('status', 'access_denied', 'log_id', v_log_id, 'results', '[]'::jsonb);
  end if;

  select coalesce(jsonb_agg(to_jsonb(m) order by m.similarity desc), '[]'::jsonb)
    into v_hits
  from public.match_chunks_for_slack_user(p_slack_user_id, p_query_embedding, p_match_count, p_match_threshold,
                                          p_filter_department, p_filter_created_year, p_filter_customer) m;

  insert into public.audit_logs
    (channel, action, profile_id, user_id, slack_user_id, department_code, query, chunk_ids, document_ids, top_similarity, metadata)
  values
    ('slack', 'search', v_prof.id, v_prof.user_id, p_slack_user_id, v_prof.department_code, p_query,
     array(select (h->>'chunk_id')::uuid from jsonb_array_elements(v_hits) h),
     array(select distinct (h->>'document_id')::uuid from jsonb_array_elements(v_hits) h),
     (select max((h->>'similarity')::real) from jsonb_array_elements(v_hits) h),
     v_meta)
  returning id into v_log_id;

  return jsonb_build_object('status', 'ok', 'log_id', v_log_id, 'results', v_hits);
end $$;

revoke execute on function public.search_and_log_for_slack_user(text, text, extensions.vector, int, real, text, text, text) from public, anon, authenticated;
grant  execute on function public.search_and_log_for_slack_user(text, text, extensions.vector, int, real, text, text, text) to service_role;

-- ---------------------------------------------------------------------
-- 回答の監査ログ（service_role 専用）
--   - 対象の検索ログ（action = 'search'）から利用者・部署・質問を複写する（呼び出し側からは受け取らない）
--   - 出典として記録できるのは、その検索で取得したチャンクだけ
--   - 1つの検索に対して回答ログは1件だけ
-- ---------------------------------------------------------------------
create function public.log_answer(
  p_search_log_id   bigint,
  p_action          text,
  p_answer          text,
  p_cited_chunk_ids uuid[],
  p_latency_ms      int,
  p_metadata        jsonb
)
returns bigint
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_search public.audit_logs;
  v_id     bigint;
begin
  if p_action not in ('answer', 'no_answer', 'error') then
    raise exception 'log_answer: 不正な action %', p_action;
  end if;
  select * into v_search from public.audit_logs where id = p_search_log_id and action = 'search';
  if not found then
    raise exception 'log_answer: 検索ログ % がありません', p_search_log_id;
  end if;
  if not (coalesce(p_cited_chunk_ids, '{}') <@ v_search.chunk_ids) then
    raise exception 'log_answer: 検索で取得していないチャンクは出典にできません';
  end if;
  if exists (select 1 from public.audit_logs a
             where a.action in ('answer', 'no_answer', 'error') and a.metadata->>'search_log_id' = p_search_log_id::text) then
    raise exception 'log_answer: 検索ログ % の回答は記録済みです', p_search_log_id;
  end if;

  insert into public.audit_logs
    (channel, action, profile_id, user_id, slack_user_id, department_code, query, answer,
     chunk_ids, document_ids, top_similarity, latency_ms, metadata)
  values
    (v_search.channel, p_action, v_search.profile_id, v_search.user_id, v_search.slack_user_id, v_search.department_code,
     v_search.query, p_answer, coalesce(p_cited_chunk_ids, '{}'),
     array(select distinct c.document_id from public.chunks c where c.id = any(coalesce(p_cited_chunk_ids, '{}'))),
     v_search.top_similarity, p_latency_ms,
     coalesce(p_metadata, '{}') || jsonb_build_object('search_log_id', p_search_log_id))
  returning id into v_id;
  return v_id;
end $$;

revoke execute on function public.log_answer(bigint, text, text, uuid[], int, jsonb) from public, anon, authenticated;
grant  execute on function public.log_answer(bigint, text, text, uuid[], int, jsonb) to service_role;
