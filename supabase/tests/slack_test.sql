-- 0005（Slack イベントの重複防止・異常終了の検出・会話履歴・検索ログのメタデータ）の検証
\set ON_ERROR_STOP on
set client_min_messages = warning;
reset role;

create function pg_temp.vec(pos int) returns extensions.vector language sql as $$
  select array_agg(case when i = pos then 1.0 else 0.0 end order by i)::real[]::extensions.vector(1536)
  from generate_series(1, 1536) i
$$;

-- ---- 1. 権限: 新しい関数・表は service_role のみ ----
do $$
declare f text;
begin
  foreach f in array array[
    'public.claim_slack_event(text,text,text,text,text,text,text)',
    'public.sweep_stale_slack_events(integer)',
    'public.search_and_log_for_slack_user(text,text,extensions.vector,integer,real,text,text,text,jsonb)'] loop
    assert not has_function_privilege('anon', f, 'execute'), f || ': anon が実行可能';
    assert not has_function_privilege('authenticated', f, 'execute'), f || ': authenticated が実行可能';
    assert has_function_privilege('service_role', f, 'execute'), f || ': service_role が実行不可';
  end loop;
  assert not has_table_privilege('anon', 'public.slack_thread_messages', 'select'), 'anon が会話履歴を読める';
  assert not has_table_privilege('authenticated', 'public.slack_thread_messages', 'select'), 'authenticated が会話履歴を読める';
  assert (select relrowsecurity from pg_class where oid = 'public.slack_thread_messages'::regclass), '会話履歴の RLS が無効';
end $$;

-- ログインユーザーは会話履歴・イベント記録を読めない（RLS・権限）
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a1', false) \gset ignored_
do $$ begin
  begin
    perform 1 from public.slack_thread_messages;
    raise exception 'authenticated が slack_thread_messages を読めた';
  exception when insufficient_privilege then null;
  end;
  assert (select count(*) from public.slack_events) = 0, 'authenticated に slack_events が見える';
end $$;
reset role;

-- ---- 2. 重複防止: event_id の再送、同じ投稿（channel + ts）への別イベント ----
set role service_role;
do $$ begin
  assert public.claim_slack_event('Ev1', 'app_mention', 'C1', 'channel', '100.1', null, 'U_HR') = 'claimed', '初回が claimed でない';
  assert public.claim_slack_event('Ev1', 'app_mention', 'C1', 'channel', '100.1', null, 'U_HR') = 'duplicate', 'event_id の再送が duplicate でない';
  assert public.claim_slack_event('Ev2', 'message',     'C1', 'channel', '100.1', null, 'U_HR') = 'duplicate', '同じ投稿への別イベントが duplicate でない';
  assert public.claim_slack_event('Ev3', 'message',     'D1', 'im',      '100.1', null, 'U_HR') = 'claimed', '別チャンネルの同時刻が claimed でない';
  assert (select count(*) from public.slack_events) = 2, 'イベント記録の件数が不正';
end $$;
reset role;

-- ---- 3. 本文を保存しない ----
do $$ begin
  assert not exists (select 1 from public.slack_events where payload <> '{}'::jsonb), 'payload に内容がある';
  begin
    insert into public.slack_events (event_id, payload) values ('EvX', '{"text": "本文"}');
    raise exception 'payload に本文を保存できてしまった';
  exception when check_violation then null;
  end;
end $$;

-- ---- 4. 異常終了の検出: 古い received / processing を error にして通知先を返す ----
update public.slack_events set status = 'processing', updated_at = now() - interval '20 minutes' where event_id = 'Ev1';
update public.slack_events set status = 'received', updated_at = now() - interval '1 minute' where event_id = 'Ev3';
set role service_role;
create temp table swept as select * from public.sweep_stale_slack_events(600);
reset role;
do $$ begin
  assert (select count(*) from swept) = 1 and (select event_id from swept) = 'Ev1', '古いイベントだけが検出されていない';
  assert (select slack_user_id || '/' || channel_id from swept) = 'U_HR/C1', '通知先が返らない';
  assert (select status from public.slack_events where event_id = 'Ev1') = 'error', '古いイベントが error にならない';
  assert (select status from public.slack_events where event_id = 'Ev3') = 'received', '新しいイベントまで error にされた';
end $$;

-- ---- 5. 検索ログに追加のメタデータ（イベント ID 等）が残り、利用者・部署は DB が決める ----
set role service_role;
create temp table r as select public.search_and_log_for_slack_user(
  'U_HR', '人事の質問', pg_temp.vec(2), 5, -1, null, null, null,
  '{"event_id": "Ev1", "channel_id": "C1", "thread_ts": "100.1", "retrieval_query": "前の質問\n人事の質問", "department": "it"}') as j;
reset role;
do $$
declare l public.audit_logs;
begin
  select * into l from public.audit_logs where id = ((select j from r)->>'log_id')::bigint;
  assert l.action = 'search' and l.slack_user_id = 'U_HR' and l.department_code = 'hr', '利用者・部署が DB で決まっていない';
  assert l.metadata->>'event_id' = 'Ev1' and l.metadata->>'thread_ts' = '100.1', '追加のメタデータが残らない';
  assert l.metadata ? 'filters' and l.metadata ? 'match_count', '既存のメタデータが失われた';
  assert not exists (select 1 from jsonb_array_elements((select j from r)->'results') h where h->>'department_code' <> 'hr'),
    'メタデータで部署を偽っても他部署が返った';
end $$;

\echo 'ALL SLACK TESTS PASSED'
