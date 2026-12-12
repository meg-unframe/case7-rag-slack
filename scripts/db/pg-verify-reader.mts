// ローカル検証用: Docker の素の Postgres を読む VerifyReader。
// 接続開始時に default_transaction_read_only=on を指定し、書き込みできない状態で読む。
import pg from "pg";
import { VERIFY_ANON_TABLES, type VerifyReader } from "../../src/lib/ingest/verify";

export class PgVerifyReader implements VerifyReader {
  private constructor(private readonly pool: pg.Pool) {}

  static async connect(url: string) {
    const pool = new pg.Pool({ connectionString: url, max: 2, options: "-c role=service_role -c default_transaction_read_only=on" });
    const { rows } = await pool.query("select current_user as role, current_setting('default_transaction_read_only') as ro");
    if (rows[0].role !== "service_role" || rows[0].ro !== "on") throw new Error("読み取り専用の service_role で接続できていません");
    return new PgVerifyReader(pool);
  }

  close() {
    return this.pool.end();
  }

  async documents() {
    return (await this.pool.query("select id, source_key, department_code, title, source_type, chunk_count, content_hash, metadata, source_url, to_json(source_modified_at) #>> '{}' as source_modified_at from public.documents")).rows;
  }

  async chunks() {
    const { rows } = await this.pool.query(
      "select document_id, department_code, chunk_index, section_title, content, page_start, page_end, embedding::text as embedding from public.chunks",
    );
    return rows.map((r) => ({ ...r, embedding: JSON.parse(r.embedding) as number[] }));
  }

  async runs(limit: number) {
    const { rows } = await this.pool.query(
      "select id, source, status, to_json(started_at) #>> '{}' as started_at, docs_seen, docs_ingested, docs_skipped, docs_failed, error from public.ingestion_runs r order by r.started_at desc limit $1",
      [limit],
    );
    return rows;
  }

  async ingestAudits() {
    return (
      await this.pool.query(
        "select action, document_ids::text[] as document_ids, metadata from public.audit_logs where action in ('ingest','ingest_skip','ingest_error') order by created_at desc",
      )
    ).rows;
  }

  /** anon ロールに切り替えて読めるか試す（読み取り専用トランザクション内、最後に必ず rollback） */
  async anonReadableTables() {
    const client = await this.pool.connect();
    const readable: string[] = [];
    try {
      for (const t of VERIFY_ANON_TABLES) {
        await client.query("begin read only");
        try {
          await client.query("set local role anon");
          await client.query(`select 1 from public.${t} limit 1`);
          readable.push(t);
        } catch (e) {
          if ((e as { code?: string }).code !== "42501") throw e; // permission denied 以外は異常
        } finally {
          await client.query("rollback");
        }
      }
    } finally {
      client.release();
    }
    return readable;
  }
}
