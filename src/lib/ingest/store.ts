import type { SupabaseClient } from "@supabase/supabase-js";
import type { DepartmentCode } from "@/lib/departments";
import { withRetry, type RetryOptions } from "@/lib/retry";

/** 取り込み結果の保存先。本番/ローカル Supabase は SupabaseStore、Docker の素の Postgres は PgStore（テスト用） */
export type DocumentRecord = {
  department_code: DepartmentCode;
  title: string;
  source_type: "pdf" | "docx";
  source_key: string;
  source_url: string | null;
  content_hash: string;
  source_modified_at: string | null;
  metadata: Record<string, unknown>;
};

export type ChunkRecord = {
  chunk_index: number;
  section_title: string | null;
  content: string;
  token_count: number | null;
  page_start: number | null;
  page_end: number | null;
  embedding: number[];
};

export type RunStats = { docs_seen: number; docs_ingested: number; docs_skipped: number; docs_failed: number };

export type AuditEntry = {
  action: "ingest" | "ingest_skip" | "ingest_error";
  department_code: DepartmentCode | null;
  document_ids: string[];
  metadata: Record<string, unknown>;
};

export type RunSource = "local" | "sharepoint";

/** 中断検出時に ingestion_runs.error へ記録する文言 */
export const STALE_RUN_ERROR = "中断: 完了しないまま終了した実行を、次回の取り込み開始時に検出しました";

export interface IngestStore {
  getContentHash(sourceKey: string): Promise<string | null>;
  /** 文書の upsert と全チャンクの置き換えを1トランザクションで行う（replace_document RPC） */
  replaceDocument(doc: DocumentRecord, chunks: ChunkRecord[]): Promise<string>;
  startRun(trigger: "cron" | "manual" | "cli", source: RunSource): Promise<string>;
  /** 進捗（処理済み件数）を途中経過として記録する */
  updateRunProgress(runId: string, stats: RunStats): Promise<void>;
  finishRun(runId: string, stats: RunStats, error?: string): Promise<void>;
  /** 同じ取り込み元で「実行中」のまま一定時間以上経過した実行を失敗（中断）扱いにし、件数を返す */
  markStaleRuns(source: RunSource, olderThanMs: number): Promise<number>;
  audit(entry: AuditEntry, channel: "cli" | "cron"): Promise<void>;
}

/** Supabase の応答エラー。HTTP ステータスを保持し、再試行判定に使う（0 = 通信失敗） */
export class StoreRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "StoreRequestError";
  }
}

type SbResult<T> = { data: T; error: { message: string } | null; status: number };

export class SupabaseStore implements IngestStore {
  constructor(
    private readonly sb: SupabaseClient,
    private readonly retry: RetryOptions = {},
  ) {}

  /** 1回の Supabase 呼び出しを、一時的な失敗のときだけ 1秒・2秒・4秒で再試行する */
  private async call<T>(label: string, run: () => PromiseLike<SbResult<T>>): Promise<T> {
    return withRetry(async () => {
      const { data, error, status } = await run();
      if (error) throw new StoreRequestError(`${label}: ${error.message}`, status);
      return data;
    }, this.retry);
  }

  async getContentHash(sourceKey: string) {
    const data = await this.call("documents 参照失敗", () =>
      this.sb.from("documents").select("content_hash").eq("source_key", sourceKey).maybeSingle(),
    );
    return (data as { content_hash: string } | null)?.content_hash ?? null;
  }

  // replace_document は文書単位の置き換えなので、再試行しても二重登録にならない
  async replaceDocument(doc: DocumentRecord, chunks: ChunkRecord[]) {
    const data = await this.call("replace_document 失敗", () =>
      this.sb.rpc("replace_document", {
        p_document: doc,
        p_chunks: chunks.map((c) => ({ ...c, embedding: JSON.stringify(c.embedding) })),
      }),
    );
    return data as string;
  }

  async startRun(trigger: "cron" | "manual" | "cli", source: RunSource) {
    const data = await this.call("ingestion_runs 作成失敗", () =>
      this.sb.from("ingestion_runs").insert({ trigger, source }).select("id").single(),
    );
    return (data as { id: string }).id;
  }

  async updateRunProgress(runId: string, stats: RunStats) {
    await this.call("ingestion_runs 進捗更新失敗", () =>
      this.sb.from("ingestion_runs").update(stats).eq("id", runId).eq("status", "running"),
    );
  }

  async finishRun(runId: string, stats: RunStats, err?: string) {
    await this.call("ingestion_runs 更新失敗", () =>
      this.sb
        .from("ingestion_runs")
        .update({
          ...stats,
          status: err || stats.docs_failed ? "failed" : "succeeded",
          finished_at: new Date().toISOString(),
          error: err ?? null,
        })
        .eq("id", runId),
    );
  }

  async markStaleRuns(source: RunSource, olderThanMs: number) {
    const cutoff = new Date(Date.now() - olderThanMs).toISOString();
    const data = await this.call("ingestion_runs 中断検出失敗", () =>
      this.sb
        .from("ingestion_runs")
        .update({ status: "failed", finished_at: new Date().toISOString(), error: STALE_RUN_ERROR })
        .eq("status", "running")
        .eq("source", source)
        .lt("started_at", cutoff)
        .select("id"),
    );
    return (data as unknown[] | null)?.length ?? 0;
  }

  async audit(entry: AuditEntry, channel: "cli" | "cron") {
    await this.call("audit_logs 書き込み失敗", () => this.sb.from("audit_logs").insert({ channel, ...entry }));
  }
}
