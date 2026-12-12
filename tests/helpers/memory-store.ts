import type { AuditEntry, ChunkRecord, DocumentRecord, IngestStore, RunSource, RunStats } from "@/lib/ingest/store";
import { STALE_RUN_ERROR } from "@/lib/ingest/store";

type Run = {
  id: string;
  source: RunSource;
  status: "running" | "succeeded" | "failed";
  startedAt: number;
  stats?: RunStats;
  error?: string;
  progress: RunStats[];
};

/** テスト用のメモリ上の IngestStore（本番の SupabaseStore と同じ契約） */
export class MemoryStore implements IngestStore {
  docs = new Map<string, { id: string; doc: DocumentRecord; chunks: ChunkRecord[] }>();
  audits: AuditEntry[] = [];
  runs = new Map<string, Run>();
  replaceCalls = 0;
  /**
   * 指定した source_key の処理開始時に想定外のエラーを投げる（プロセス異常終了の代わり）。
   * 文書単位の失敗（IngestError）ではないため、実行全体が中止される。
   */
  crashOn = new Set<string>();

  async getContentHash(k: string) {
    if (this.crashOn.has(k)) throw new Error(`simulated crash at ${k}`);
    return this.docs.get(k)?.doc.content_hash ?? null;
  }
  async findOtherByContentHash(contentHash: string, exceptSourceKey: string) {
    const hit = [...this.docs.values()].filter((x) => x.doc.content_hash === contentHash && x.doc.source_key !== exceptSourceKey).sort((a, b) => a.doc.source_key.localeCompare(b.doc.source_key))[0];
    return hit ? { id: hit.id, source_key: hit.doc.source_key } : null;
  }
  async replaceDocument(doc: DocumentRecord, chunks: ChunkRecord[]) {
    this.replaceCalls++;
    const id = this.docs.get(doc.source_key)?.id ?? `doc-${this.docs.size + 1}`;
    this.docs.set(doc.source_key, { id, doc, chunks });
    return id;
  }
  async startRun(_trigger: string, source: RunSource) {
    const id = `run-${this.runs.size + 1}`;
    this.runs.set(id, { id, source, status: "running", startedAt: Date.now(), progress: [] });
    return id;
  }
  async updateRunProgress(id: string, stats: RunStats) {
    const r = this.runs.get(id)!;
    if (r.status === "running") r.progress.push({ ...stats });
  }
  async finishRun(id: string, stats: RunStats, error?: string) {
    const r = this.runs.get(id)!;
    Object.assign(r, { stats, error, status: error || stats.docs_failed ? "failed" : "succeeded" });
  }
  async markStaleRuns(source: RunSource, olderThanMs: number) {
    let n = 0;
    for (const r of this.runs.values()) {
      if (r.status === "running" && r.source === source && r.startedAt < Date.now() - olderThanMs) {
        Object.assign(r, { status: "failed", error: STALE_RUN_ERROR });
        n++;
      }
    }
    return n;
  }
  async audit(e: AuditEntry) {
    this.audits.push(e);
  }
  /** プロセスが異常終了して「実行中」のまま残った実行を再現する */
  simulateAbandonedRun(source: RunSource, ageMs: number) {
    const id = `run-${this.runs.size + 1}`;
    this.runs.set(id, { id, source, status: "running", startedAt: Date.now() - ageMs, progress: [] });
    return id;
  }
}
