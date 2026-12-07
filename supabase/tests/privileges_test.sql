-- 関数の実行権限の検証（0002 適用後の期待状態）。失敗すると例外で停止する。
\set ON_ERROR_STOP on
set client_min_messages = warning;
reset role;

create temp table expected (fn text, anon bool, authenticated bool, service_role bool);
insert into expected values
  ('public.current_department()', false, true,  true),
  ('public.is_admin()',           false, true,  true),
  ('public.match_chunks(extensions.vector,integer,real,text,text,text)',                     false, true,  true),
  ('public.match_chunks_for_slack_user(text,extensions.vector,integer,real,text,text,text)', false, false, true),
  ('public.search_and_log(text,extensions.vector,integer,real,text,text,text)',              false, true,  false),
  ('public.search_and_log_for_slack_user(text,text,extensions.vector,integer,real,text,text,text,jsonb)', false, false, true),
  ('public.claim_slack_event(text,text,text,text,text,text,text)',              false, false, true),
  ('public.sweep_stale_slack_events(integer)',                                  false, false, true),
  ('public.consume_query_quota(text,uuid,text,integer,integer,text)',          false, false, true),
  ('public.log_answer(bigint,text,text,uuid[],integer,jsonb)',                              false, false, true),
  ('public.replace_document(jsonb,jsonb)',                                    false, false, true);

do $$
declare r record;
begin
  for r in select * from expected loop
    assert has_function_privilege('anon',          r.fn, 'execute') = r.anon,          r.fn || ': anon の権限が期待と異なる';
    assert has_function_privilege('authenticated', r.fn, 'execute') = r.authenticated, r.fn || ': authenticated の権限が期待と異なる';
    assert has_function_privilege('service_role',  r.fn, 'execute') = r.service_role,  r.fn || ': service_role の権限が期待と異なる';
  end loop;
end $$;

-- 未認証は実際に呼び出せない
set role anon;
do $$ begin
  begin
    perform public.current_department();
    raise exception 'anon が current_department を実行できてしまった';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.is_admin();
    raise exception 'anon が is_admin を実行できてしまった';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;

-- 全テーブルで RLS が有効
do $$ begin
  assert not exists (
    select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity
  ), 'RLS が無効なテーブルがある';
  assert (select count(*) from pg_policies where schemaname = 'public') = 5, 'ポリシー数が5でない';
end $$;

\echo 'ALL PRIVILEGE TESTS PASSED'
