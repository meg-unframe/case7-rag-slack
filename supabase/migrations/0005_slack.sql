-- =====================================================================
-- 0005: Slack ボット連携（フェーズ5）
--   - slack_events: 重複処理防止と処理状態の記録。メッセージ本文は保存しない（payload は使わない）
--       event_id（Slack の再送）と channel + message_ts（同じ投稿への複数イベント）の両方で重複を防ぐ
--   - claim_slack_event / sweep_stale_slack_events（service_role 専用）
--   - slack_thread_messages: スレッド内の会話履歴（同一スレッド・同一利用者）。保存期間は暫定30日
--   - search_and_log_for_slack_user に p_extra_metadata を追加（イベント ID・チャンネル等を検索ログに残す）
-- 既存の権限は緩和しない（新しい表・関数はすべて service_role のみ）
-- =====================================================================

-- ---------------------------------------------------------------------
-- slack_events: 本文を持たない処理記録に変更
-- ---------------------------------------------------------------------
alter table public.slack_events
  alter column payload set default '{}'::jsonb,
  add column event_type    text,
  add column channel_id    text,
  add column channel_type  text,
  add column message_ts    text,
  add column thread_ts     text,
  add column slack_user_id text,
  add column updated_at    timestamptz not null default now(),
  add column notified_at   timestamptz;

comment on column public.slack_events.payload is '使用しない（メッセージ本文を保存しない方針）。常に {}';

create unique index slack_events_message_uniq
  on public.slack_events (channel_id, message_ts)
  where channel_id is not null and message_ts is not null;
create index slack_events_status_idx on public.slack_events (status, updated_at);

alter table public.slack_events
  add constraint slack_events_no_payload check (payload = '{}'::jsonb);

-- 受け付け: 新規なら 'claimed'、event_id か channel + message_ts が既にあれば 'duplicate'
create function public.claim_slack_event(
  p_event_id      text,
  p_event_type    text,
  p_channel_id    text,
  p_channel_type  text,
  p_message_ts    text,
  p_thread_ts     text,
  p_slack_user_id text
)
returns text
language plpgsql volatile security definer
set search_path = ''
as $$
declare v_n int;
begin
  insert into public.slack_events
    (event_id, event_type, channel_id, channel_type, message_ts, thread_ts, slack_user_id)
  values
    (p_event_id, p_event_type, p_channel_id, p_channel_type, p_message_ts, p_thread_ts, p_slack_user_id)
  on conflict do nothing;
  get diagnostics v_n = row_count;
  return case when v_n = 1 then 'claimed' else 'duplicate' end;
end $$;

-- 異常終了の検出: received / processing のまま一定時間を過ぎたイベントを error にし、通知先を返す
create function public.sweep_stale_slack_events(p_older_than_seconds int default 600)
returns table (event_id text, channel_id text, channel_type text, message_ts text, thread_ts text, slack_user_id text)
language sql volatile security definer
set search_path = ''
as $$
  update public.slack_events e
     set status = 'error',
         error = '中断: 処理が完了しないまま終了しました',
         finished_at = now(),
         updated_at = now()
   where e.status in ('received', 'processing')
     and e.updated_at < now() - make_interval(secs => p_older_than_seconds)
  returning e.event_id, e.channel_id, e.channel_type, e.message_ts, e.thread_ts, e.slack_user_id
$$;

revoke execute on function public.claim_slack_event(text, text, text, text, text, text, text) from public, anon, authenticated;
grant  execute on function public.claim_slack_event(text, text, text, text, text, text, text) to service_role;
revoke execute on function public.sweep_stale_slack_events(int) from public, anon, authenticated;
grant  execute on function public.sweep_stale_slack_events(int) to service_role;

-- ---------------------------------------------------------------------
-- 会話履歴（同一スレッド・同一利用者）。保存期間は暫定30日（処理のたびに古いものを削除）
-- ---------------------------------------------------------------------
create table public.slack_thread_messages (
  id            bigint generated always as identity primary key,
  channel_id    text not null,
  thread_ts     text not null,
  slack_user_id text not null,
  role          text not null check (role in ('user', 'assistant')),
  content       text not null,
  audit_log_id  bigint,
  created_at    timestamptz not null default now()
);
create index slack_thread_messages_lookup on public.slack_thread_messages (channel_id, thread_ts, slack_user_id, id desc);
create index slack_thread_messages_created on public.slack_thread_messages (created_at);

alter table public.slack_thread_messages enable row level security;
-- ポリシーなし = クライアント（anon / authenticated）からは一切不可
revoke all on public.slack_thread_messages from anon, authenticated;

-- ---------------------------------------------------------------------
-- search_and_log_for_slack_user に p_extra_metadata を追加（引数が変わるため drop → create、権限を再付与）
-- ---------------------------------------------------------------------
drop function public.search_and_log_for_slack_user(text, text, extensions.vector, int, real, text, text, text);

create function public.search_and_log_for_slack_user(
  p_slack_user_id       text,
  p_query               text,
  p_query_embedding     extensions.vector(1536),
  p_match_count         int   default 5,
  p_match_threshold     real  default 0.0,
  p_filter_department   text  default null,
  p_filter_created_year text  default null,
  p_filter_customer     text  default null,
  p_extra_metadata      jsonb default null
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
  v_meta    jsonb := coalesce(p_extra_metadata, '{}'::jsonb)
                     || jsonb_build_object('filters', v_filters, 'match_count', p_match_count, 'match_threshold', p_match_threshold);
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

revoke execute on function public.search_and_log_for_slack_user(text, text, extensions.vector, int, real, text, text, text, jsonb) from public, anon, authenticated;
grant  execute on function public.search_and_log_for_slack_user(text, text, extensions.vector, int, real, text, text, text, jsonb) to service_role;
