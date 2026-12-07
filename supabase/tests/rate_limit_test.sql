-- 0006（利用回数の制限）の検証。rls_test.sql の利用者（人事 ...a1 / U_HR）を利用する。
-- 同時リクエストによるすり抜けの検証は、複数の接続が必要なため Node の結合テスト（rag-e2e）で行う。
\set ON_ERROR_STOP on
set client_min_messages = warning;
reset role;

-- ---- 1. 権限: service_role のみ。表はクライアントから使えない ----
do $$ begin
  assert not has_function_privilege('anon', 'public.consume_query_quota(text,uuid,text,integer,integer,text)', 'execute'), 'anon が実行可能';
  assert not has_function_privilege('authenticated', 'public.consume_query_quota(text,uuid,text,integer,integer,text)', 'execute'), 'authenticated が実行可能（上限を自分で指定できてしまう）';
  assert has_function_privilege('service_role', 'public.consume_query_quota(text,uuid,text,integer,integer,text)', 'execute'), 'service_role が実行不可';
  assert not has_table_privilege('anon', 'public.query_quota_events', 'select'), 'anon が表を読める';
  assert not has_table_privilege('authenticated', 'public.query_quota_events', 'insert'), 'authenticated が表に書ける';
  assert (select relrowsecurity from pg_class where oid = 'public.query_quota_events'::regclass), 'RLS が無効';
  assert (select count(*) from pg_policies where schemaname = 'public' and tablename = 'query_quota_events') = 0, 'ポリシーがある';
end $$;

set role service_role;
create temp table r (n int, j jsonb);

-- ---- 2. 1分間の上限: 5回まで通り、6回目は拒否して audit_logs に error を記録 ----
insert into r select i, public.consume_query_quota('web', '00000000-0000-0000-0000-0000000000a1', null, 5, 100, '質問' || i)
from generate_series(1, 6) i;
do $$ begin
  assert (select count(*) from r where (j->>'allowed')::boolean) = 5, '1分間に5回通らない';
  assert (select j->>'allowed' from r where n = 6) = 'false', '6回目が拒否されない';
  assert (select j->>'limit' from r where n = 6) = 'per_minute', '拒否理由が per_minute でない';
  assert (select (j->>'retry_after_seconds')::int between 1 and 60 from r where n = 6), 'retry_after_seconds が不正';
  assert (select (j->>'remaining_minute')::int from r where n = 5) = 0, '残り回数が不正';
end $$;
do $$
declare l public.audit_logs;
begin
  select * into l from public.audit_logs where id = ((select j from r where n = 6)->>'log_id')::bigint;
  assert l.action = 'error' and l.channel = 'web', '超過が action=error で記録されない';
  assert l.metadata->>'reason' = 'rate_limited' and l.metadata->>'limit' = 'per_minute', '超過の理由が記録されない';
  assert l.user_id = '00000000-0000-0000-0000-0000000000a1' and l.department_code = 'hr' and l.query = '質問6', '利用者・部署・質問が記録されない';
  assert (select count(*) from public.audit_logs where metadata->>'reason' = 'rate_limited') = 1, '許可した分まで error が記録された';
end $$;

-- ---- 3. 1人あたり: Web と Slack の同じ人（profile）は合算。別の人は別枠 ----
do $$ begin
  assert (public.consume_query_quota('slack', null, 'U_HR', 5, 100)->>'allowed') = 'false', '同じ人の Slack が別枠になっている';
  assert (public.consume_query_quota('web', '00000000-0000-0000-0000-0000000000a2', null, 5, 100)->>'allowed') = 'true', '別の人まで制限された';
  -- 未登録の利用者も経路ごとの ID で制限される
  assert (public.consume_query_quota('slack', null, 'U_UNREGISTERED', 1, 100)->>'allowed') = 'true', '未登録 1回目';
  assert (public.consume_query_quota('slack', null, 'U_UNREGISTERED', 1, 100)->>'allowed') = 'false', '未登録が制限されない';
end $$;

-- ---- 4. 1日の上限: 1分の枠外（過去の記録）も1日の合計に数える ----
insert into public.query_quota_events (quota_key, channel, created_at)
select 'profile:' || (select id from public.profiles where slack_user_id = 'U_IT'), 'web', now() - interval '2 hours'
from generate_series(1, 3);
do $$
declare j jsonb;
begin
  j := public.consume_query_quota('web', '00000000-0000-0000-0000-0000000000a2', null, 5, 4);
  assert j->>'allowed' = 'false' and j->>'limit' = 'per_day', '1日の上限が効かない（過去3回 + 今日1回 = 4回）';
  assert (j->>'retry_after_seconds')::int > 60, '1日の上限の retry_after が短すぎる';
end $$;

-- ---- 5. 1日より古い記録は数えない ----
update public.query_quota_events set created_at = now() - interval '25 hours'
where quota_key = 'profile:' || (select id from public.profiles where slack_user_id = 'U_IT');
do $$ begin
  assert (public.consume_query_quota('web', '00000000-0000-0000-0000-0000000000a2', null, 5, 4)->>'allowed') = 'true', '1日より古い記録を数えている';
end $$;

-- ---- 6. 入力の検証 ----
do $$ begin
  begin
    perform public.consume_query_quota('email', null, 'x', 5, 100);
    raise exception '不正な channel が通った';
  exception when raise_exception then
    if sqlerrm not like '%不正な channel%' then raise; end if;
  end;
  begin
    perform public.consume_query_quota('web', null, null, 5, 100);
    raise exception '利用者 ID なしが通った';
  exception when raise_exception then
    if sqlerrm not like '%利用者 ID%' then raise; end if;
  end;
  begin
    perform public.consume_query_quota('web', '00000000-0000-0000-0000-0000000000a1', null, 0, 100);
    raise exception '上限0が通った';
  exception when raise_exception then
    if sqlerrm not like '%1以上%' then raise; end if;
  end;
end $$;
reset role;

-- ---- 7. ログインユーザーは直接呼べない（上限を自分で指定して回避できない） ----
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a1', false) \gset ignored_
do $$ begin
  begin
    perform public.consume_query_quota('web', '00000000-0000-0000-0000-0000000000a1', null, 100000, 100000);
    raise exception 'authenticated が consume_query_quota を実行できた';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;

\echo 'ALL RATE LIMIT TESTS PASSED'
