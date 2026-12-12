// ローカル検証用: Docker の素の Postgres に直接つなぐ IngestStore。
// 本番と同じ replace_document 関数を呼ぶので、保存処理の検証になる。本番では使わない。
import pg from "pg";
import { STALE_RUN_ERROR, type AuditEntry, type ChunkRecord, type DocumentRecord, type IngestStore, type RunSource, type RunStats, type SourceStateReader } from "../../src/lib/ingest/store";

export class PgStore implements IngestStore, SourceStateReader {
  private constructor(private readonly client: pg.Pool) {}

  /** 並列取り込み（最大5）に合わせて接続プールを使う。各接続は本番の secret key と同じ service_role で実行 */
  static async connect(url: string): Promise<PgStore> {
    // 接続開始時のパラメータで role を指定（接続後に SET ROLE するとクエリと競合しうるため）
    const pool = new pg.Pool({ connectionString: url, max: 5, options: "-c role=service_role" });
    const { rows } = await pool.query("select current_user as role");
    if (rows[0].role !== "service_role") throw new Error(`service_role で接続できていません: ${rows[0].role}`);
    return new PgStore(pool);
  }

  async close() {
    await this.client.end();
  }

  async getContentHash(sourceKey: string) {
    const r = await this.client.query("select content_hash from public.documents where source_key = $1", [sourceKey]);
    return (r.rows[0]?.content_hash as string | undefined) ?? null;
  }

  async findOtherByContentHash(contentHash: string, exceptSourceKey: string) {
    const r = await this.client.query(
      "select id, source_key from public.documents where content_hash = $1 and source_key <> $2 order by source_key limit 1",
      [contentHash, exceptSourceKey],
    );
    return (r.rows[0] as { id: string; source_key: string } | undefined) ?? null;
  }

  async listSourceModifiedAt(prefix: string) {
    const r = await this.client.query(
      "select source_key, source_modified_at from public.documents where starts_with(source_key, $1) order by source_key",
      [prefix],
    );
    return new Map<string, string | null>(r.rows.map((x) => [x.source_key as string, x.source_modified_at ? new Date(x.source_modified_at).toISOString() : null]));
  }

  async replaceDocument(doc: DocumentRecord, chunks: ChunkRecord[]) {
    const r = await this.client.query("select public.replace_document($1::jsonb, $2::jsonb) as id", [
      JSON.stringify(doc),
      JSON.stringify(chunks.map((c) => ({ ...c, embedding: JSON.stringify(c.embedding) }))),
    ]);
    return r.rows[0].id as string;
  }

  async startRun(trigger: string, source: string) {
    const r = await this.client.query("insert into public.ingestion_runs (trigger, source) values ($1, $2) returning id", [trigger, source]);
    return r.rows[0].id as string;
  }

  async updateRunProgress(runId: string, s: RunStats) {
    await this.client.query(
      `update public.ingestion_runs set docs_seen=$2, docs_ingested=$3, docs_skipped=$4, docs_failed=$5
       where id=$1 and status='running'`,
      [runId, s.docs_seen, s.docs_ingested, s.docs_skipped, s.docs_failed],
    );
  }

  async markStaleRuns(source: RunSource, olderThanMs: number) {
    const r = await this.client.query(
      `update public.ingestion_runs set status='failed', finished_at=now(), error=$3
       where status='running' and source=$1 and started_at < now() - make_interval(secs => $2::double precision / 1000)`,
      [source, olderThanMs, STALE_RUN_ERROR],
    );
    return r.rowCount ?? 0;
  }

  async finishRun(runId: string, s: RunStats, error?: string) {
    await this.client.query(
      `update public.ingestion_runs set docs_seen=$2, docs_ingested=$3, docs_skipped=$4, docs_failed=$5,
         status=$6, finished_at=now(), error=$7 where id=$1`,
      [runId, s.docs_seen, s.docs_ingested, s.docs_skipped, s.docs_failed, error || s.docs_failed ? "failed" : "succeeded", error ?? null],
    );
  }

  async audit(e: AuditEntry, channel: string) {
    await this.client.query(
      "insert into public.audit_logs (channel, action, department_code, document_ids, metadata) values ($1,$2,$3,$4,$5)",
      [channel, e.action, e.department_code, e.document_ids, e.metadata],
    );
  }
}
