-- 0003（ページ番号・replace_document）の検証。rls_test.sql のユーザー（人事: ...a1）を利用する。
\set ON_ERROR_STOP on
set client_min_messages = warning;
reset role;

create function pg_temp.vecjson(pos int, dims int default 1536) returns text language sql as $$
  select '[' || string_agg(case when i = pos then '1' else '0' end, ',' order by i) || ']'
  from generate_series(1, dims) i
$$;

create function pg_temp.doc(hash text, dept text default 'hr') returns jsonb language sql as $$
  select jsonb_build_object(
    'department_code', dept, 'title', 'テスト文書', 'source_type', 'pdf',
    'source_key', 'ingest-test.pdf', 'source_url', null, 'content_hash', hash,
    'metadata', jsonb_build_object('confidentiality', '社外秘'))
$$;

create function pg_temp.chunk(idx int, ps int, pe int, emb text) returns jsonb language sql as $$
  select jsonb_build_object('chunk_index', idx, 'section_title', idx || '. 見出し', 'content', '本文' || idx,
                            'token_count', null, 'page_start', ps, 'page_end', pe, 'embedding', emb)
$$;

-- ---- 1. 権限: service_role 以外は実行不可 ----
do $$ begin
  assert not has_function_privilege('anon', 'public.replace_document(jsonb,jsonb)', 'execute'), 'anon が replace_document を実行可能';
  assert not has_function_privilege('authenticated', 'public.replace_document(jsonb,jsonb)', 'execute'), 'authenticated が replace_document を実行可能';
  assert has_function_privilege('service_role', 'public.replace_document(jsonb,jsonb)', 'execute'), 'service_role が replace_document を実行不可';
end $$;

set role service_role;

-- ---- 2. 新規取り込み: 2チャンク（PDF ページあり / Word 相当のページなし） ----
create temp table ids (label text, id uuid);
insert into ids select 'v1', public.replace_document(
  pg_temp.doc('h-v1'),
  jsonb_build_array(pg_temp.chunk(0, 1, 1, pg_temp.vecjson(10)), pg_temp.chunk(1, null, null, pg_temp.vecjson(11))));

do $$ begin
  assert (select chunk_count from public.documents where source_key = 'ingest-test.pdf') = 2, 'chunk_count が2でない';
  assert (select count(*) from public.chunks c join public.documents d on d.id = c.document_id
          where d.source_key = 'ingest-test.pdf' and c.department_code = 'hr') = 2, 'チャンクの部署が文書と一致しない';
  assert (select page_start from public.chunks c join public.documents d on d.id = c.document_id
          where d.source_key = 'ingest-test.pdf' and c.chunk_index = 0) = 1, 'page_start が保存されない';
  assert (select page_start is null and page_end is null from public.chunks c join public.documents d on d.id = c.document_id
          where d.source_key = 'ingest-test.pdf' and c.chunk_index = 1), 'ページなしチャンクが NULL でない';
  assert (select metadata->>'confidentiality' from public.documents where source_key = 'ingest-test.pdf') = '社外秘', '機密度がメタデータに残らない';
end $$;

-- ---- 3. 再取り込み: 同じ文書IDのままチャンクが置き換わる ----
insert into ids select 'v2', public.replace_document(pg_temp.doc('h-v2'), jsonb_build_array(pg_temp.chunk(0, 2, 3, pg_temp.vecjson(12))));
do $$ begin
  assert (select count(distinct id) from ids) = 1, '再取り込みで文書IDが変わった';
  assert (select count(*) from public.chunks where document_id = (select id from ids limit 1)) = 1, '古いチャンクが残っている';
  assert (select content_hash from public.documents where source_key = 'ingest-test.pdf') = 'h-v2', 'content_hash が更新されない';
  assert (select page_end from public.chunks where document_id = (select id from ids limit 1)) = 3, '複数ページ範囲が保存されない';
end $$;

-- ---- 4. 異常系: 途中で失敗したら全体が元のまま（アトミック） ----
do $$ begin
  -- 2件目の次元が不正
  begin
    perform public.replace_document(pg_temp.doc('h-bad'),
      jsonb_build_array(pg_temp.chunk(0, 1, 1, pg_temp.vecjson(1)), pg_temp.chunk(1, 1, 1, pg_temp.vecjson(1, 3))));
    raise exception '次元不正が通ってしまった';
  exception when data_exception then null;
  end;
  -- 不正なページ範囲
  begin
    perform public.replace_document(pg_temp.doc('h-bad'), jsonb_build_array(pg_temp.chunk(0, 0, 1, pg_temp.vecjson(1))));
    raise exception 'page_start=0 が通ってしまった';
  exception when check_violation then null;
  end;
  begin
    perform public.replace_document(pg_temp.doc('h-bad'), jsonb_build_array(pg_temp.chunk(0, 3, 2, pg_temp.vecjson(1))));
    raise exception 'page_end < page_start が通ってしまった';
  exception when check_violation then null;
  end;
  -- 空のチャンク配列
  begin
    perform public.replace_document(pg_temp.doc('h-bad'), '[]'::jsonb);
    raise exception '空チャンクが通ってしまった';
  exception when raise_exception then
    if sqlerrm not like '%1件以上%' then raise; end if;
  end;
  -- 部署マスタにない部署
  begin
    perform public.replace_document(pg_temp.doc('h-bad', 'unknown'), jsonb_build_array(pg_temp.chunk(0, 1, 1, pg_temp.vecjson(1))));
    raise exception '未知の部署が通ってしまった';
  exception when foreign_key_violation then null;
  end;

  assert (select content_hash from public.documents where source_key = 'ingest-test.pdf') = 'h-v2', '失敗した取り込みで文書が変わった';
  assert (select count(*) from public.chunks c join public.documents d on d.id = c.document_id
          where d.source_key = 'ingest-test.pdf') = 1, '失敗した取り込みでチャンクが変わった';
end $$;

-- ---- 5. RLS: 人事ユーザーには見え、IT ユーザーには見えない ----
reset role;
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a1', false) \gset ignored_
do $$ begin
  assert exists (select 1 from public.chunks c join public.documents d on d.id = c.document_id
                 where d.source_key = 'ingest-test.pdf'), '人事ユーザーに自部署の取り込み文書が見えない';
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a2', false) \gset ignored_
do $$ begin
  assert not exists (select 1 from public.documents where source_key = 'ingest-test.pdf'), 'IT ユーザーに人事の取り込み文書が見える';
end $$;
reset role;

\echo 'ALL INGESTION TESTS PASSED'
