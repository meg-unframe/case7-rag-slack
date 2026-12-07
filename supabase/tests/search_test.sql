-- 0004（検索 + 監査ログの同一トランザクション、絞り込み、回答ログ）の検証。
-- rls_test.sql のユーザー（人事 ...a1 / U_HR、IT ...a2 / U_IT、管理者 ...a3）を利用する。
\set ON_ERROR_STOP on
set client_min_messages = warning;
reset role;

create function pg_temp.vec(pos int) returns extensions.vector language sql as $$
  select array_agg(case when i = pos then 1.0 else 0.0 end order by i)::real[]::extensions.vector(1536)
  from generate_series(1, 1536) i
$$;

-- 人事の文書を2件追加（作成年・客先で絞り込めるように）
insert into public.documents (id, department_code, title, source_type, source_key, content_hash, metadata) values
  ('20000000-0000-0000-0000-000000000001', 'hr', '人事2023', 'pdf', 'hr-2023.pdf', 'h', '{"created_year": "2023年", "customer": "架空社X", "confidentiality": "社外秘"}'),
  ('20000000-0000-0000-0000-000000000002', 'hr', '人事2024', 'pdf', 'hr-2024.pdf', 'h', '{"created_year": "2024年", "customer": "架空社Y", "confidentiality": "社外秘"}');
insert into public.chunks (document_id, department_code, chunk_index, section_title, content, page_start, page_end, embedding) values
  ('20000000-0000-0000-0000-000000000001', 'hr', 0, '1. 概要', '2023年の人事文書', 1, 1, pg_temp.vec(2)),
  ('20000000-0000-0000-0000-000000000002', 'hr', 0, '1. 概要', '2024年の人事文書', 3, 4, pg_temp.vec(2));

-- 登録されていない Web ユーザー
insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000a9', 'nobody@example.com');

create temp table out (label text, j jsonb);
grant all on out to authenticated, service_role;
-- 期待値: 人事のチャンク・文書の数（先に実行されるテストが追加した分も含む）
create temp table hr_counts as
  select (select count(*) from public.chunks where department_code = 'hr') as chunks,
         (select count(*) from public.documents where department_code = 'hr') as docs;
grant select on hr_counts to authenticated, service_role;

-- ---- 1. 権限 ----
do $$
declare f text;
begin
  -- Web 用 RPC は authenticated のみ、Slack 用・回答ログは service_role のみ
  assert not has_function_privilege('anon', 'public.search_and_log(text,extensions.vector,integer,real,text,text,text)', 'execute'), 'anon が search_and_log を実行可能';
  assert has_function_privilege('authenticated', 'public.search_and_log(text,extensions.vector,integer,real,text,text,text)', 'execute'), 'authenticated が search_and_log を実行不可';
  foreach f in array array[
    'public.search_and_log_for_slack_user(text,text,extensions.vector,integer,real,text,text,text,jsonb)',
    'public.log_answer(bigint,text,text,uuid[],integer,jsonb)'] loop
    assert not has_function_privilege('anon', f, 'execute'), f || ': anon が実行可能';
    assert not has_function_privilege('authenticated', f, 'execute'), f || ': authenticated が実行可能';
    assert has_function_privilege('service_role', f, 'execute'), f || ': service_role が実行不可';
  end loop;
  -- 内部関数は anon から使えない
  assert not has_function_privilege('anon', 'private.log_web_search(text,text,uuid[],uuid[],real,jsonb)', 'execute'), 'anon が private.log_web_search を実行可能';
end $$;

-- ---- 2. Web（人事）: 検索結果は人事のみ、出典の列がそろい、監査ログが同時に保存される ----
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a1', false) \gset ignored_
insert into out select 'hr', public.search_and_log('人事の質問', pg_temp.vec(2), 10, -1);
do $$
declare j jsonb := (select j from out where label = 'hr');
begin
  assert j->>'status' = 'ok', '人事: status が ok でない';
  assert jsonb_array_length(j->'results') = (select chunks from hr_counts), '人事: 自部署の全チャンクが返らない';
  assert (select chunks from hr_counts) >= 3, '前提: 人事のチャンクが3件未満';
  assert not exists (select 1 from jsonb_array_elements(j->'results') h where h->>'department_code' <> 'hr'), '人事: 他部署チャンクが混入';
  assert (select count(*) from jsonb_array_elements(j->'results') h
          where h ? 'document_title' and h ? 'section_title' and h ? 'page_start' and h ? 'page_end' and h ? 'source_key' and h ? 'created_year' and h ? 'customer')
         = (select chunks from hr_counts),
    '人事: 出典・メタデータの列が欠けている';
  assert (j->'results'->0->>'similarity')::real >= (j->'results'->1->>'similarity')::real, '人事: 類似度の降順でない';
end $$;
-- 人事ユーザー自身は監査ログを読めない（管理者のみ）
do $$ begin
  assert (select count(*) from public.audit_logs) = 0, '一般ユーザーが監査ログを読める';
end $$;
-- 監査ログへの直接書き込みは不可
do $$ begin
  begin
    insert into public.audit_logs (channel, action) values ('web', 'search');
    raise exception '一般ユーザーが audit_logs に直接書き込めた';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;
do $$
declare j jsonb := (select j from out where label = 'hr');
declare l public.audit_logs;
begin
  select * into l from public.audit_logs where id = (j->>'log_id')::bigint;
  assert l.action = 'search' and l.channel = 'web', '検索ログの種類が不正';
  assert l.user_id = '00000000-0000-0000-0000-0000000000a1' and l.department_code = 'hr', '検索ログの利用者・部署が不正';
  assert l.query = '人事の質問', '検索ログに質問がない';
  assert cardinality(l.chunk_ids) = (select chunks from hr_counts) and cardinality(l.document_ids) = (select docs from hr_counts),
    '検索ログに取得したチャンク・文書が記録されない';
  assert l.top_similarity is not null, '検索ログに最大類似度がない';
end $$;

-- ---- 3. 絞り込み（作成年・客先・部署）。RLS の範囲を広げることはできない ----
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a1', false) \gset ignored_
insert into out select 'y2023', public.search_and_log('q', pg_temp.vec(2), 10, -1, null, '2023年', null);
insert into out select 'cY',    public.search_and_log('q', pg_temp.vec(2), 10, -1, null, null, '架空社Y');
insert into out select 'both',  public.search_and_log('q', pg_temp.vec(2), 10, -1, 'hr', '2024年', '架空社Y');
insert into out select 'none',  public.search_and_log('q', pg_temp.vec(2), 10, -1, null, '2023年', '架空社Y');
insert into out select 'it',    public.search_and_log('q', pg_temp.vec(3), 10, -1, 'it');
reset role;
do $$ begin
  assert (select jsonb_array_length(j->'results') from out where label = 'y2023') = 1, '作成年の絞り込みが効かない';
  assert (select j->'results'->0->>'document_title' from out where label = 'y2023') = '人事2023', '作成年の絞り込み結果が不正';
  assert (select j->'results'->0->>'customer' from out where label = 'cY') = '架空社Y', '客先の絞り込みが効かない';
  assert (select jsonb_array_length(j->'results') from out where label = 'cY') = 1, '客先の絞り込み件数が不正';
  assert (select j->'results'->0->>'page_end' from out where label = 'both') = '4', '複合条件・ページ範囲が不正';
  assert (select jsonb_array_length(j->'results') from out where label = 'none') = 0, '条件に合わないのに結果がある';
  assert (select jsonb_array_length(j->'results') from out where label = 'it') = 0, '部署フィルタで他部署（IT）が見えた';
  assert (select metadata->'filters'->>'created_year' from public.audit_logs where id = (select (j->>'log_id')::bigint from out where label = 'y2023')) = '2023年',
    '絞り込み条件が監査ログに残らない';
end $$;

-- ---- 4. 部署未登録の Web ユーザー: 結果なし・access_denied を記録 ----
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a9', false) \gset ignored_
insert into out select 'nobody', public.search_and_log('未登録の質問', pg_temp.vec(2), 10, -1);
reset role;
do $$ begin
  assert (select j->>'status' from out where label = 'nobody') = 'access_denied', '未登録ユーザーが access_denied にならない';
  assert (select jsonb_array_length(j->'results') from out where label = 'nobody') = 0, '未登録ユーザーに結果が返った';
  assert (select action from public.audit_logs where id = (select (j->>'log_id')::bigint from out where label = 'nobody')) = 'access_denied',
    'access_denied が記録されない';
end $$;

-- ---- 5. 未ログイン（anon）は実行できない ----
select set_config('request.jwt.claim.sub', '', false) \gset ignored_
set role anon;
do $$ begin
  begin
    perform public.search_and_log('q', pg_temp.vec(2));
    raise exception 'anon が search_and_log を実行できた';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;

-- ---- 6. 同一トランザクション: 監査ログを保存できなければ検索結果も返らない ----
create function pg_temp.fail_audit() returns trigger language plpgsql as $$
begin
  if new.query = 'FAIL_AUDIT' then raise exception 'audit write failed (test)'; end if;
  return new;
end $$;
create trigger zz_fail_audit before insert on public.audit_logs for each row execute function pg_temp.fail_audit();
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a1', false) \gset ignored_
do $$
declare r jsonb;
begin
  begin
    r := public.search_and_log('FAIL_AUDIT', pg_temp.vec(2), 10, -1);
    raise exception '監査ログ失敗時に検索結果が返った: %', r;
  exception when raise_exception then
    if sqlerrm not like '%audit write failed%' then raise; end if;
  end;
end $$;
reset role;
set role service_role;
do $$ begin
  begin
    perform public.search_and_log_for_slack_user('U_HR', 'FAIL_AUDIT', pg_temp.vec(2), 10, -1);
    raise exception 'Slack: 監査ログ失敗時に検索結果が返った';
  exception when raise_exception then
    if sqlerrm not like '%audit write failed%' then raise; end if;
  end;
end $$;
reset role;
drop trigger zz_fail_audit on public.audit_logs;
do $$ begin
  assert not exists (select 1 from public.audit_logs where query = 'FAIL_AUDIT'), '失敗した検索の監査ログが残っている';
end $$;

-- ---- 7. Slack: 部署は slack_user_id から決まる。未登録は access_denied ----
set role service_role;
insert into out select 'slack_hr', public.search_and_log_for_slack_user('U_HR', 'Slackの質問', pg_temp.vec(3), 10, -1);
insert into out select 'slack_unknown', public.search_and_log_for_slack_user('U_UNKNOWN', 'だれ？', pg_temp.vec(3), 10, -1);
reset role;
do $$ begin
  assert (select j->>'status' from out where label = 'slack_hr') = 'ok', 'Slack(人事): status が ok でない';
  assert not exists (select 1 from out, jsonb_array_elements(j->'results') h where label = 'slack_hr' and h->>'department_code' <> 'hr'),
    'Slack(人事): 他部署チャンクが混入';
  assert (select channel || '/' || action || '/' || slack_user_id || '/' || department_code from public.audit_logs
          where id = (select (j->>'log_id')::bigint from out where label = 'slack_hr')) = 'slack/search/U_HR/hr', 'Slack の検索ログが不正';
  assert (select j->>'status' from out where label = 'slack_unknown') = 'access_denied', 'Slack 未登録が access_denied にならない';
  assert (select action from public.audit_logs where id = (select (j->>'log_id')::bigint from out where label = 'slack_unknown')) = 'access_denied',
    'Slack 未登録の access_denied が記録されない';
end $$;

-- ---- 8. 回答ログ: 利用者は検索ログから複写、出典は取得したチャンクに限る、1検索1回答 ----
set role service_role;
do $$
declare
  s     jsonb := (select j from out where label = 'hr');
  sid   bigint := (s->>'log_id')::bigint;
  c1    uuid := (s->'results'->0->>'chunk_id')::uuid;
  other uuid := (select c.id from public.chunks c join public.documents d on d.id = c.document_id where d.department_code = 'it' limit 1);
  aid   bigint;
  l     public.audit_logs;
begin
  -- 取得していないチャンク（IT）を出典にはできない
  begin
    perform public.log_answer(sid, 'answer', '回答', array[other], 100, '{}');
    raise exception '取得していないチャンクを出典として記録できた';
  exception when raise_exception then
    if sqlerrm not like '%取得していないチャンク%' then raise; end if;
  end;
  -- 検索ログ以外を指定できない
  begin
    perform public.log_answer((select (j->>'log_id')::bigint from out where label = 'nobody'), 'answer', 'x', '{}', 1, '{}');
    raise exception 'access_denied のログに回答を記録できた';
  exception when raise_exception then
    if sqlerrm not like '%検索ログ%がありません%' then raise; end if;
  end;

  aid := public.log_answer(sid, 'answer', '出典付きの回答', array[c1], 1234, '{"model": "fake"}');
  select * into l from public.audit_logs where id = aid;
  assert l.action = 'answer' and l.channel = 'web' and l.user_id = '00000000-0000-0000-0000-0000000000a1' and l.department_code = 'hr',
    '回答ログの利用者・部署が検索ログと一致しない';
  assert l.query = '人事の質問' and l.answer = '出典付きの回答' and l.chunk_ids = array[c1] and cardinality(l.document_ids) = 1,
    '回答ログの内容が不正';
  assert l.latency_ms = 1234 and l.metadata->>'search_log_id' = sid::text and l.metadata->>'model' = 'fake', '回答ログのメタデータが不正';

  -- 同じ検索に2回目の回答は記録できない
  begin
    perform public.log_answer(sid, 'no_answer', '該当なし', '{}', 1, '{}');
    raise exception '同じ検索に回答を2回記録できた';
  exception when raise_exception then
    if sqlerrm not like '%記録済み%' then raise; end if;
  end;
  begin
    perform public.log_answer(sid, 'hack', 'x', '{}', 1, '{}');
    raise exception '不正な action を記録できた';
  exception when raise_exception then
    if sqlerrm not like '%不正な action%' then raise; end if;
  end;
end $$;
reset role;

-- ---- 9. 管理者は監査ログを読める（既存ポリシーのまま） ----
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a3', false) \gset ignored_
do $$ begin
  assert (select count(*) from public.audit_logs where action in ('search', 'answer', 'access_denied')) >= 3, '管理者が監査ログを読めない';
end $$;
reset role;

\echo 'ALL SEARCH TESTS PASSED'
