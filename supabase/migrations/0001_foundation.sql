-- =====================================================================
-- 案件7 RAGナレッジ検索 + Slack連携ボット : フェーズ1 基盤スキーマ
--
--  - 6部署マスタ / 利用者プロフィール（Supabase Auth・Slack ID 紐付け）
--  - 文書 / セクション単位チャンク（vector(1536)）
--  - 部署別 RLS（他部署の文書・チャンクは SELECT 不可）
--  - ベクトル検索 RPC（Web: RLS 経由 / Slack: サーバー専用）
--  - 監査ログ（追記専用）/ Slack イベント重複排除 / 取り込み実行履歴
-- =====================================================================

create extension if not exists vector with schema extensions;
create extension if not exists pgcrypto with schema extensions;

-- ---------------------------------------------------------------------
-- 部署マスタ（6部署）
-- ---------------------------------------------------------------------
create table public.departments (
  code        text primary key check (code ~ '^[a-z_]+$'),
  name        text not null unique,          -- 文書ヘッダ「部署: ○○」と一致させる表示名
  sort_order  int  not null default 0
);

insert into public.departments (code, name, sort_order) values
  ('strategy',       '戦略', 1),
  ('operations',     '業務', 2),
  ('it',             'IT',   3),
  ('hr',             '人事', 4),
  ('sales',          '営業', 5),
  ('administration', '管理', 6);  -- 管理部。権限の role='admin' とは別物

-- ---------------------------------------------------------------------
-- 利用者プロフィール（1ユーザー = 1部署）
--   Web ログインは auth.users、Slack は slack_user_id で解決する。
--   Slack だけの利用者もいるため user_id は NULL 可。
-- ---------------------------------------------------------------------
create table public.profiles (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid unique references auth.users (id) on delete cascade,
  slack_user_id    text unique,
  display_name     text,
  department_code  text not null references public.departments (code),
  role             text not null default 'member' check (role in ('member', 'admin')),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  check (user_id is not null or slack_user_id is not null)
);

-- ---------------------------------------------------------------------
-- 文書
-- ---------------------------------------------------------------------
create table public.documents (
  id               uuid primary key default gen_random_uuid(),
  department_code  text not null references public.departments (code),
  title            text not null,
  source_type      text not null check (source_type in ('pdf', 'docx', 'sharepoint')),
  source_key       text not null unique,      -- 取り込み元の一意キー（ファイル名 / SharePoint driveItem id）
  source_url       text,                      -- 出典リンク（SharePoint の webUrl など）
  content_hash     text not null,             -- 変更検知（同一ハッシュなら再取り込みしない）
  source_modified_at timestamptz,             -- SharePoint の lastModifiedDateTime（差分取り込み用）
  metadata         jsonb not null default '{}'::jsonb,  -- 客先・作成年・機密度など
  chunk_count      int  not null default 0,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create index documents_department_idx on public.documents (department_code);

-- ---------------------------------------------------------------------
-- チャンク（セクション単位）
--   department_code は documents からの非正規化コピー。
--   RLS 判定と検索時の絞り込みを JOIN なしで行うため。
--   トリガーで documents と常に一致させる。
-- ---------------------------------------------------------------------
create table public.chunks (
  id               uuid primary key default gen_random_uuid(),
  document_id      uuid not null references public.documents (id) on delete cascade,
  department_code  text not null references public.departments (code),
  chunk_index      int  not null,
  section_title    text,                      -- 例「4. ROI 試算」
  content          text not null,             -- 埋め込み・回答生成に使う本文
  token_count      int,
  embedding        extensions.vector(1536) not null,
  created_at       timestamptz not null default now(),
  unique (document_id, chunk_index)
);
create index chunks_document_idx   on public.chunks (document_id);
create index chunks_department_idx on public.chunks (department_code);
create index chunks_embedding_hnsw on public.chunks
  using hnsw (embedding extensions.vector_cosine_ops);

create or replace function public.chunks_sync_department()
returns trigger language plpgsql set search_path = '' as $$
begin
  select d.department_code into new.department_code
  from public.documents d where d.id = new.document_id;
  return new;
end $$;

create trigger chunks_sync_department
  before insert or update of document_id, department_code on public.chunks
  for each row execute function public.chunks_sync_department();

create or replace function public.documents_propagate_department()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.department_code is distinct from old.department_code then
    update public.chunks set department_code = new.department_code
    where document_id = new.id;
  end if;
  return new;
end $$;

create trigger documents_propagate_department
  after update of department_code on public.documents
  for each row execute function public.documents_propagate_department();

create or replace function public.touch_updated_at()
returns trigger language plpgsql set search_path = '' as $$
begin new.updated_at = now(); return new; end $$;

create trigger documents_touch before update on public.documents
  for each row execute function public.touch_updated_at();
create trigger profiles_touch before update on public.profiles
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------
-- 監査ログ（追記専用）
-- ---------------------------------------------------------------------
create table public.audit_logs (
  id               bigint generated always as identity primary key,
  created_at       timestamptz not null default now(),
  channel          text not null check (channel in ('slack', 'web', 'cron', 'cli')),
  action           text not null check (action in (
                     'search', 'answer', 'no_answer', 'access_denied',
                     'ingest', 'ingest_skip', 'ingest_error', 'error')),
  profile_id       uuid references public.profiles (id) on delete set null,
  user_id          uuid,
  slack_user_id    text,
  department_code  text references public.departments (code),
  query            text,
  answer           text,
  document_ids     uuid[] not null default '{}',
  chunk_ids        uuid[] not null default '{}',
  top_similarity   real,
  latency_ms       int,
  metadata         jsonb not null default '{}'::jsonb
);
create index audit_logs_created_idx on public.audit_logs (created_at desc);
create index audit_logs_department_idx on public.audit_logs (department_code, created_at desc);

create or replace function public.audit_logs_block_mutation()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception 'audit_logs は追記専用です（% は禁止）', tg_op;
end $$;

create trigger audit_logs_no_update_delete
  before update or delete on public.audit_logs
  for each row execute function public.audit_logs_block_mutation();

-- ---------------------------------------------------------------------
-- Slack イベント重複排除（3秒以内に ACK できず再送された場合の二重処理防止）
-- ---------------------------------------------------------------------
create table public.slack_events (
  event_id     text primary key,
  received_at  timestamptz not null default now(),
  status       text not null default 'received'
               check (status in ('received', 'processing', 'done', 'error')),
  payload      jsonb not null,
  error        text,
  finished_at  timestamptz
);

-- ---------------------------------------------------------------------
-- 取り込み実行履歴（Cron / 手動）
-- ---------------------------------------------------------------------
create table public.ingestion_runs (
  id            uuid primary key default gen_random_uuid(),
  trigger       text not null check (trigger in ('cron', 'manual', 'cli')),
  source        text not null check (source in ('local', 'sharepoint')),
  status        text not null default 'running' check (status in ('running', 'succeeded', 'failed')),
  started_at    timestamptz not null default now(),
  finished_at   timestamptz,
  docs_seen     int not null default 0,
  docs_ingested int not null default 0,
  docs_skipped  int not null default 0,
  docs_failed   int not null default 0,
  error         text
);

-- =====================================================================
-- RLS
-- =====================================================================

-- 現在ログイン中ユーザーの部署 / 管理者判定（RLS の再帰を避けるため definer）
create or replace function public.current_department()
returns text language sql stable security definer set search_path = '' as $$
  select p.department_code from public.profiles p where p.user_id = auth.uid()
$$;

create or replace function public.is_admin()
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((select p.role = 'admin' from public.profiles p where p.user_id = auth.uid()), false)
$$;

alter table public.departments    enable row level security;
alter table public.profiles       enable row level security;
alter table public.documents      enable row level security;
alter table public.chunks         enable row level security;
alter table public.audit_logs     enable row level security;
alter table public.slack_events   enable row level security;
alter table public.ingestion_runs enable row level security;

-- 部署マスタ: ログインユーザーは参照可
create policy departments_read on public.departments
  for select to authenticated using (true);

-- プロフィール: 自分の行のみ参照（変更はサーバーのみ）
create policy profiles_read_own on public.profiles
  for select to authenticated using (user_id = auth.uid());

-- 文書・チャンク: 自部署のみ参照（管理者でも他部署の文書は見せない）
create policy documents_read_own_department on public.documents
  for select to authenticated using (department_code = public.current_department());

create policy chunks_read_own_department on public.chunks
  for select to authenticated using (department_code = public.current_department());

-- 監査ログ: 管理者のみ参照。書き込みはサーバー（secret key）のみ
create policy audit_logs_admin_read on public.audit_logs
  for select to authenticated using (public.is_admin());

-- slack_events / ingestion_runs: ポリシーなし = クライアントからは一切不可

-- anon には何も見せない
revoke all on all tables in schema public from anon;

-- =====================================================================
-- ベクトル検索 RPC
-- =====================================================================

-- Web（ログインユーザー）用: security invoker なので上記 RLS がそのまま効く
create or replace function public.match_chunks(
  query_embedding extensions.vector(1536),
  match_count     int  default 5,
  match_threshold real default 0.0
)
returns table (
  chunk_id        uuid,
  document_id     uuid,
  document_title  text,
  department_code text,
  section_title   text,
  content         text,
  source_url      text,
  similarity      real
)
language sql stable security invoker
set search_path = ''
set hnsw.iterative_scan = strict_order  -- 部署フィルタで件数が欠けないように（pgvector 0.8+）
as $$
  select c.id, d.id, d.title, c.department_code, c.section_title, c.content, d.source_url,
         (1 - (c.embedding operator(extensions.<=>) query_embedding))::real as similarity
  from public.chunks c
  join public.documents d on d.id = c.document_id
  where 1 - (c.embedding operator(extensions.<=>) query_embedding) >= match_threshold
  order by c.embedding operator(extensions.<=>) query_embedding
  limit least(greatest(match_count, 1), 50)
$$;

-- Slack 用: サーバー（service_role）専用。
--   部署は呼び出し側から受け取らず、slack_user_id から profiles を引いて決める。
--   未登録ユーザーは 0 件（= 何も見せない）。
create or replace function public.match_chunks_for_slack_user(
  p_slack_user_id text,
  query_embedding extensions.vector(1536),
  match_count     int  default 5,
  match_threshold real default 0.0
)
returns table (
  chunk_id        uuid,
  document_id     uuid,
  document_title  text,
  department_code text,
  section_title   text,
  content         text,
  source_url      text,
  similarity      real
)
language sql stable security definer
set search_path = ''
set hnsw.iterative_scan = strict_order
as $$
  with me as (
    select p.department_code from public.profiles p where p.slack_user_id = p_slack_user_id
  )
  select c.id, d.id, d.title, c.department_code, c.section_title, c.content, d.source_url,
         (1 - (c.embedding operator(extensions.<=>) query_embedding))::real as similarity
  from public.chunks c
  join public.documents d on d.id = c.document_id
  join me on me.department_code = c.department_code
  where 1 - (c.embedding operator(extensions.<=>) query_embedding) >= match_threshold
  order by c.embedding operator(extensions.<=>) query_embedding
  limit least(greatest(match_count, 1), 50)
$$;

revoke execute on function public.match_chunks_for_slack_user(text, extensions.vector, int, real)
  from public, anon, authenticated;
grant execute on function public.match_chunks_for_slack_user(text, extensions.vector, int, real)
  to service_role;

revoke execute on function public.match_chunks(extensions.vector, int, real) from public, anon;
grant execute on function public.match_chunks(extensions.vector, int, real) to authenticated, service_role;
