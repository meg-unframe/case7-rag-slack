import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { VERIFY_ANON_TABLES, type AuditRow, type ChunkRow, type DocRow, type RunRow, type VerifyReader } from "./verify";

/**
 * 本番 Supabase 用の読み取り専用 Reader。select（HTTP GET）のみを使い、書き込み・RPC 実行はしない。
 *  - admin: Secret Key のクライアント（RLS をバイパスして全件を読む）
 *  - anon : Publishable Key のクライアント（未認証で読めないことの確認だけに使う）
 */
export class SupabaseVerifyReader implements VerifyReader {
  constructor(
    private readonly admin: SupabaseClient,
    private readonly anon: SupabaseClient,
  ) {}

  static fromEnv(url: string, secretKey: string, publishableKey: string) {
    const opts = { auth: { persistSession: false, autoRefreshToken: false } };
    return new SupabaseVerifyReader(createClient(url, secretKey, opts), createClient(url, publishableKey, opts));
  }

  private async all<T>(table: string, columns: string, order?: { column: string; ascending: boolean }, limit = 10_000): Promise<T[]> {
    let q = this.admin.from(table).select(columns).limit(limit);
    if (order) q = q.order(order.column, { ascending: order.ascending });
    const { data, error } = await q;
    if (error) throw new Error(`${table} の読み取りに失敗: ${error.message}`);
    return data as T[];
  }

  documents() {
    return this.all<DocRow>("documents", "id,source_key,department_code,title,source_type,chunk_count,content_hash,metadata,source_url,source_modified_at");
  }

  async chunks() {
    const rows = await this.all<Omit<ChunkRow, "embedding"> & { embedding: string | number[] }>(
      "chunks",
      "document_id,department_code,chunk_index,section_title,content,page_start,page_end,embedding",
    );
    // PostgREST は vector を "[0.1,0.2,...]" の文字列で返す
    return rows.map((r) => ({ ...r, embedding: typeof r.embedding === "string" ? (JSON.parse(r.embedding) as number[]) : r.embedding }));
  }

  runs(limit: number) {
    return this.all<RunRow>(
      "ingestion_runs",
      "id,source,status,started_at,docs_seen,docs_ingested,docs_skipped,docs_failed,error",
      { column: "started_at", ascending: false },
      limit,
    );
  }

  async ingestAudits() {
    const { data, error } = await this.admin
      .from("audit_logs")
      .select("action,document_ids,metadata")
      .in("action", ["ingest", "ingest_skip", "ingest_error"])
      .order("created_at", { ascending: false })
      .limit(10_000);
    if (error) throw new Error(`audit_logs の読み取りに失敗: ${error.message}`);
    return data as AuditRow[];
  }

  async anonReadableTables() {
    const readable: string[] = [];
    for (const t of VERIFY_ANON_TABLES) {
      const { error } = await this.anon.from(t).select("*").limit(1);
      if (!error) readable.push(t);
    }
    return readable;
  }
}
