-- =====================================================================
-- 0006: 利用回数の制限（フェーズ7 段階2）
--   - 1人あたり「1分間に N 回・1日に M 回」まで（N・M はアプリの環境変数から渡す）
--   - 「数える」と「記録する」を1トランザクション内で、利用者ごとの advisory lock で直列化する
--     → 同時リクエストでも上限を超えて通らない
--   - 上限超過は audit_logs に action = 'error'（metadata.reason = 'rate_limited'）で記録
--   - 外部 AI API（Embedding / Claude）を呼ぶ前にアプリが呼び出す。超過時は呼び出さない
--
-- 利用者の数え方: profiles に登録済みなら profile 単位（Web と Slack を合算）、未登録なら経路ごとの ID 単位
-- 既存の権限は緩和しない: 新しい表・関数は service_role のみ（クライアントからは使えない）
-- =====================================================================

create table public.query_quota_events (
  id          bigint generated always as identity primary key,
  quota_key   text not null,
  channel     text not null check (channel in ('web', 'slack')),
  created_at  timestamptz not null default now()
);
create index query_quota_events_key_time on public.query_quota_events (quota_key, created_at desc);

alter table public.query_quota_events enable row level security;
-- ポリシーなし = クライアント（anon / authenticated）からは一切不可
revoke all on public.query_quota_events from anon, authenticated;

create function public.consume_query_quota(
  p_channel       text,
  p_user_id       uuid,
  p_slack_user_id text,
  p_per_minute    int,
  p_per_day       int,
  p_query         text default null
)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_prof   record;
  v_key    text;
  v_minute int;
  v_day    int;
  v_limit  text;
  v_since  timestamptz;
  v_retry  int;
  v_log_id bigint;
begin
  if p_channel not in ('web', 'slack') then
    raise exception 'consume_query_quota: 不正な channel %', p_channel;
  end if;
  if (p_channel = 'web' and p_user_id is null) or (p_channel = 'slack' and p_slack_user_id is null) then
    raise exception 'consume_query_quota: 利用者 ID がありません';
  end if;
  if p_per_minute is null or p_per_day is null or p_per_minute < 1 or p_per_day < 1 then
    raise exception 'consume_query_quota: 上限は1以上で指定してください';
  end if;

  select p.id, p.user_id, p.slack_user_id, p.department_code into v_prof
  from public.profiles p
  where (p_channel = 'web' and p.user_id = p_user_id) or (p_channel = 'slack' and p.slack_user_id = p_slack_user_id)
  limit 1;
  v_key := coalesce('profile:' || v_prof.id::text, p_channel || ':' || coalesce(p_user_id::text, p_slack_user_id));

  -- 同じ利用者の同時リクエストを直列化（トランザクション終了で自動解放）
  perform pg_advisory_xact_lock(hashtextextended('query_quota:' || v_key, 0));

  select count(*) filter (where e.created_at > now() - interval '1 minute'), count(*)
    into v_minute, v_day
  from public.query_quota_events e
  where e.quota_key = v_key and e.created_at > now() - interval '1 day';

  if v_minute >= p_per_minute or v_day >= p_per_day then
    if v_day >= p_per_day then
      v_limit := 'per_day';
      select min(e.created_at) into v_since from public.query_quota_events e
       where e.quota_key = v_key and e.created_at > now() - interval '1 day';
      v_retry := greatest(1, ceil(extract(epoch from (v_since + interval '1 day' - now())))::int);
    else
      v_limit := 'per_minute';
      select min(e.created_at) into v_since from public.query_quota_events e
       where e.quota_key = v_key and e.created_at > now() - interval '1 minute';
      v_retry := greatest(1, ceil(extract(epoch from (v_since + interval '1 minute' - now())))::int);
    end if;

    insert into public.audit_logs (channel, action, profile_id, user_id, slack_user_id, department_code, query, metadata)
    values (p_channel, 'error', v_prof.id, coalesce(v_prof.user_id, p_user_id), coalesce(p_slack_user_id, v_prof.slack_user_id),
            v_prof.department_code, p_query,
            jsonb_build_object('stage', 'rate_limit', 'reason', 'rate_limited', 'limit', v_limit,
                               'per_minute', p_per_minute, 'per_day', p_per_day,
                               'count_minute', v_minute, 'count_day', v_day, 'retry_after_seconds', v_retry))
    returning id into v_log_id;
    return jsonb_build_object('allowed', false, 'limit', v_limit, 'retry_after_seconds', v_retry, 'log_id', v_log_id);
  end if;

  insert into public.query_quota_events (quota_key, channel) values (v_key, p_channel);
  -- 1日より古い記録は不要（数えるのは直近1日のみ）
  delete from public.query_quota_events e where e.quota_key = v_key and e.created_at < now() - interval '2 days';

  return jsonb_build_object('allowed', true,
                            'remaining_minute', p_per_minute - v_minute - 1,
                            'remaining_day', p_per_day - v_day - 1);
end $$;

revoke execute on function public.consume_query_quota(text, uuid, text, int, int, text) from public, anon, authenticated;
grant  execute on function public.consume_query_quota(text, uuid, text, int, int, text) to service_role;
