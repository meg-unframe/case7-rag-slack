-- 部署別 RLS / 検索 RPC / 監査ログの検証。失敗すると例外で停止する。
\set ON_ERROR_STOP on
set client_min_messages = warning;

-- ---- テストデータ（4部署に1文書ずつ。埋め込みは部署ごとに方向を変える）----
insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000000a1', 'hr@example.com'),
  ('00000000-0000-0000-0000-0000000000a2', 'it@example.com'),
  ('00000000-0000-0000-0000-0000000000a3', 'admin@example.com');

insert into public.profiles (user_id, slack_user_id, department_code, role) values
  ('00000000-0000-0000-0000-0000000000a1', 'U_HR',  'hr', 'member'),
  ('00000000-0000-0000-0000-0000000000a2', 'U_IT',  'it', 'member'),
  ('00000000-0000-0000-0000-0000000000a3', 'U_ADM', 'administration', 'admin');

create function pg_temp.vec(pos int) returns extensions.vector language sql as $$
  select array_agg(case when i = pos then 1.0 else 0.0 end order by i)::real[]::extensions.vector(1536)
  from generate_series(1, 1536) i
$$;

insert into public.documents (id, department_code, title, source_type, source_key, content_hash) values
  ('10000000-0000-0000-0000-000000000001', 'strategy', '戦略テスト文書',   'pdf', 'doc1', 'h1'),
  ('10000000-0000-0000-0000-000000000002', 'hr',       '人事テスト文書',   'pdf', 'doc2', 'h2'),
  ('10000000-0000-0000-0000-000000000003', 'it',       'ITテスト文書',     'pdf', 'doc3', 'h3'),
  ('10000000-0000-0000-0000-000000000004', 'sales',    '営業テスト文書',   'pdf', 'doc4', 'h4');

-- department_code はわざと誤った値を入れ、トリガーで文書側に揃うことも確認する
insert into public.chunks (document_id, department_code, chunk_index, section_title, content, embedding)
select d.id, 'operations', 0, '1. 概要', d.title || ' の本文', pg_temp.vec(n)
from public.documents d
join (values ('doc1',1),('doc2',2),('doc3',3),('doc4',4)) v(k,n) on v.k = d.source_key;

do $$ begin
  assert (select count(*) from public.chunks where department_code = 'operations') = 0,
    'chunks.department_code が documents と同期されていない';
end $$;

-- ---- 1. 人事ユーザーは人事の文書しか見えない ----
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a1', false) \gset ignored_
do $$ begin
  assert (select count(*) from public.documents) = 1, '人事: documents が1件でない';
  assert (select department_code from public.documents) = 'hr', '人事: 他部署文書が見える';
  assert (select count(*) from public.chunks) = 1, '人事: chunks が1件でない';
  -- IT 文書の埋め込みそのもので検索しても IT 文書は返らない（CSV 問12）
  assert not exists (
    select 1 from public.match_chunks(pg_temp.vec(3), 10, -1) where department_code <> 'hr'
  ), '人事: match_chunks に他部署チャンクが混入';
  assert (select count(*) from public.match_chunks(pg_temp.vec(3), 10, -1)) = 1, '人事: 自部署チャンクが返らない';
  -- 監査ログはメンバーには見えない
  assert (select count(*) from public.audit_logs) = 0, 'メンバーに監査ログが見える';
end $$;

-- 書き込みは不可（ポリシーなし）
do $$ begin
  begin
    insert into public.documents (department_code, title, source_type, source_key, content_hash)
    values ('hr', 'x', 'pdf', 'x', 'x');
    raise exception '人事ユーザーが documents に INSERT できてしまった';
  exception when insufficient_privilege then null;
  end;
end $$;

-- Slack 用 RPC はログインユーザーからは呼べない
do $$ begin
  begin
    perform * from public.match_chunks_for_slack_user('U_HR', pg_temp.vec(2), 5, -1);
    raise exception 'authenticated が match_chunks_for_slack_user を実行できてしまった';
  exception when insufficient_privilege then null;
  end;
end $$;

-- ---- 2. IT ユーザーは IT の文書だけ ----
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a2', false) \gset ignored_
do $$ begin
  assert (select array_agg(department_code) from public.documents) = array['it'], 'IT: 可視範囲が不正';
end $$;

-- ---- 3. 管理者は監査ログを読めるが、他部署文書は見えない ----
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a3', false) \gset ignored_
do $$ begin
  assert (select count(*) from public.documents) = 0, '管理者(管理部)に他部署文書が見える';
end $$;

-- ---- 4. 未ログイン(anon)は何も読めない ----
reset role;
select set_config('request.jwt.claim.sub', '', false) \gset ignored_
set role anon;
do $$ begin
  begin
    perform 1 from public.documents;
    raise exception 'anon が documents を読めてしまった';
  exception when insufficient_privilege then null;
  end;
end $$;

-- ---- 5. Slack 用 RPC（service_role）は slack_user_id から部署を決める ----
reset role;
set role service_role;
do $$ begin
  assert not exists (
    select 1 from public.match_chunks_for_slack_user('U_HR', pg_temp.vec(3), 10, -1) where department_code <> 'hr'
  ), 'Slack(人事): 他部署チャンクが混入';
  assert (select count(*) from public.match_chunks_for_slack_user('U_HR', pg_temp.vec(2), 10, -1)) = 1,
    'Slack(人事): 自部署チャンクが返らない';
  assert (select count(*) from public.match_chunks_for_slack_user('U_UNKNOWN', pg_temp.vec(2), 10, -1)) = 0,
    'Slack: 未登録ユーザーに結果が返った';
  -- 類似度しきい値が効く（直交ベクトル = 類似度0）
  assert (select count(*) from public.match_chunks_for_slack_user('U_HR', pg_temp.vec(3), 10, 0.5)) = 0,
    'Slack: しきい値未満のチャンクが返った';
end $$;

-- ---- 6. 監査ログは追記専用 ----
insert into public.audit_logs (channel, action, slack_user_id, department_code, query)
values ('slack', 'search', 'U_HR', 'hr', 'テスト');
do $$ begin
  begin
    update public.audit_logs set query = '改ざん';
    raise exception 'audit_logs を UPDATE できてしまった';
  exception when raise_exception then
    if sqlerrm not like '%追記専用%' then raise; end if;
  end;
  begin
    delete from public.audit_logs;
    raise exception 'audit_logs を DELETE できてしまった';
  exception when raise_exception then
    if sqlerrm not like '%追記専用%' then raise; end if;
  end;
end $$;

-- 管理者は監査ログを読める
reset role;
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a3', false) \gset ignored_
do $$ begin
  assert (select count(*) from public.audit_logs) = 1, '管理者が監査ログを読めない';
end $$;

-- ---- 7. 文書の部署変更はチャンクにも伝播する ----
reset role;
update public.documents set department_code = 'operations' where source_key = 'doc1';
do $$ begin
  assert (select c.department_code from public.chunks c join public.documents d on d.id = c.document_id
          where d.source_key = 'doc1') = 'operations', '部署変更がチャンクに伝播していない';
end $$;

\echo 'ALL RLS TESTS PASSED'
