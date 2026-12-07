-- =====================================================================
-- 0003: 取り込み（フェーズ2）
--   - chunks にページ番号（page_start / page_end）を追加
--     PDF のみ設定。Word は正確なページが取れないため NULL（捏造しない）
--   - replace_document: 文書 upsert + 全チャンク置き換えを1トランザクションで行う（service_role 専用）
--
-- 検索関数（match_chunks / match_chunks_for_slack_user）へのページ番号の反映は
-- 検索実装時（フェーズ3）に別マイグレーションで行う。本マイグレーションでは変更しない。
-- =====================================================================

alter table public.chunks
  add column page_start int,
  add column page_end   int,
  add constraint chunks_page_range check (
    (page_start is null and page_end is null)
    or (page_start >= 1 and page_end >= page_start)
  );

create or replace function public.replace_document(p_document jsonb, p_chunks jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_doc_id uuid;
  v_count  int;
begin
  if p_chunks is null or jsonb_typeof(p_chunks) <> 'array' or jsonb_array_length(p_chunks) = 0 then
    raise exception 'replace_document: p_chunks は1件以上の配列が必要です';
  end if;
  v_count := jsonb_array_length(p_chunks);

  insert into public.documents as d
    (department_code, title, source_type, source_key, source_url,
     content_hash, source_modified_at, metadata, chunk_count)
  select r.department_code, r.title, r.source_type, r.source_key, r.source_url,
         r.content_hash, r.source_modified_at, coalesce(r.metadata, '{}'::jsonb), v_count
  from jsonb_to_record(p_document) as r(
    department_code text, title text, source_type text, source_key text, source_url text,
    content_hash text, source_modified_at timestamptz, metadata jsonb)
  on conflict (source_key) do update set
    department_code    = excluded.department_code,
    title              = excluded.title,
    source_type        = excluded.source_type,
    source_url         = excluded.source_url,
    content_hash       = excluded.content_hash,
    source_modified_at = excluded.source_modified_at,
    metadata           = excluded.metadata,
    chunk_count        = excluded.chunk_count
  returning d.id into v_doc_id;

  delete from public.chunks where document_id = v_doc_id;

  -- department_code は chunks_sync_department トリガーが documents から設定する
  insert into public.chunks
    (document_id, department_code, chunk_index, section_title, content,
     token_count, page_start, page_end, embedding)
  select v_doc_id, p_document->>'department_code', c.chunk_index, c.section_title, c.content,
         c.token_count, c.page_start, c.page_end, c.embedding::extensions.vector(1536)
  from jsonb_to_recordset(p_chunks) as c(
    chunk_index int, section_title text, content text, token_count int,
    page_start int, page_end int, embedding text);

  return v_doc_id;
end $$;

revoke execute on function public.replace_document(jsonb, jsonb) from public, anon, authenticated;
grant  execute on function public.replace_document(jsonb, jsonb) to service_role;
