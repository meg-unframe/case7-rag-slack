import { EMBEDDING_DIMENSIONS } from "@/lib/env";
import { isBoilerplate } from "./boilerplate";
import { PIPELINE_VERSION, DEFAULT_STALE_RUN_MS, type PreparedDocument } from "./pipeline";
import { DEFAULT_CHUNK_OPTIONS } from "./types";

/**
 * 取り込み後の検証（読み取り専用）。
 * 期待値は手元のファイルを prepareDocument（dry-run と同じ処理、API 不使用）で作り、DB の内容と照合する。
 * DB の読み取りは VerifyReader で差し替える（本番: Supabase / ローカル: Docker の Postgres）。
 */
export type DocRow = {
  id: string;
  source_key: string;
  department_code: string;
  title: string;
  source_type: string;
  chunk_count: number;
  content_hash: string;
  metadata: Record<string, unknown>;
};
export type ChunkRow = {
  document_id: string;
  department_code: string;
  chunk_index: number;
  section_title: string | null;
  content: string;
  page_start: number | null;
  page_end: number | null;
  embedding: number[];
};
export type RunRow = {
  id: string;
  status: string;
  started_at: string;
  docs_seen: number;
  docs_ingested: number;
  docs_skipped: number;
  docs_failed: number;
  error: string | null;
};
export type AuditRow = { action: string; document_ids: string[]; metadata: Record<string, unknown> };

export interface VerifyReader {
  documents(): Promise<DocRow[]>;
  chunks(): Promise<ChunkRow[]>;
  /** started_at の新しい順 */
  runs(limit: number): Promise<RunRow[]>;
  ingestAudits(): Promise<AuditRow[]>;
  /** 未認証（anon / Publishable Key）で各テーブルが読めないこと。読めたテーブル名を返す */
  anonReadableTables(): Promise<string[]>;
}

export type CheckLevel = "pass" | "fail" | "warn";
export type CheckResult = { id: string; title: string; level: CheckLevel; details: string[] };

const NORM_TOLERANCE = 0.01;
const TABLES = ["departments", "profiles", "documents", "chunks", "audit_logs", "slack_events", "ingestion_runs"];
export { TABLES as VERIFY_ANON_TABLES };

export async function verifyIngest(
  reader: VerifyReader,
  expected: PreparedDocument[],
  opts: { expectModel: string; now?: () => number },
): Promise<CheckResult[]> {
  const now = opts.now ?? Date.now;
  const [docs, chunks, runs, audits, anonReadable] = await Promise.all([
    reader.documents(),
    reader.chunks(),
    reader.runs(20),
    reader.ingestAudits(),
    reader.anonReadableTables(),
  ]);
  const results: CheckResult[] = [];
  const check = (id: string, title: string, problems: string[], warnOnly = false) =>
    results.push({ id, title, level: problems.length ? (warnOnly ? "warn" : "fail") : "pass", details: problems });

  const byKey = new Map(docs.map((d) => [d.source_key, d]));
  const chunksByDoc = new Map<string, ChunkRow[]>();
  for (const c of chunks) (chunksByDoc.get(c.document_id) ?? chunksByDoc.set(c.document_id, []).get(c.document_id)!).push(c);
  for (const list of chunksByDoc.values()) list.sort((a, b) => a.chunk_index - b.chunk_index);
  const found = expected.map((e) => ({ e, d: byKey.get(e.sourceKey) })).filter((x): x is { e: PreparedDocument; d: DocRow } => !!x.d);

  check("C01", `対象文書がすべて存在する（${expected.length}件）`, expected.filter((e) => !byKey.has(e.sourceKey)).map((e) => `${e.sourceKey} がない`));

  const expectedKeys = new Set(expected.map((e) => e.sourceKey));
  check("C02", "対象外の文書がない", docs.filter((d) => !expectedKeys.has(d.source_key)).map((d) => `${d.source_key}（部署 ${d.department_code}）`), true);

  check(
    "C03",
    "部署が文書の記載どおりで、チャンクの部署が文書と一致",
    found.flatMap(({ e, d }) => [
      ...(d.department_code !== e.header.departmentCode ? [`${e.sourceKey}: DB=${d.department_code} 期待=${e.header.departmentCode}`] : []),
      ...(chunksByDoc.get(d.id) ?? []).filter((c) => c.department_code !== d.department_code).map((c) => `${e.sourceKey}#${c.chunk_index}: チャンクの部署 ${c.department_code}`),
    ]),
  );

  check(
    "C04",
    "チャンク数が期待どおりで documents.chunk_count と一致",
    found.flatMap(({ e, d }) => {
      const n = chunksByDoc.get(d.id)?.length ?? 0;
      return n === e.chunks.length && d.chunk_count === n ? [] : [`${e.sourceKey}: 実際=${n} chunk_count=${d.chunk_count} 期待=${e.chunks.length}`];
    }),
  );

  check(
    "C05",
    "内容が手元のファイルと一致（content_hash・見出し・本文）",
    found.flatMap(({ e, d }) => {
      const out: string[] = [];
      if (d.content_hash !== e.contentHash) out.push(`${e.sourceKey}: content_hash 不一致（別の版・別の設定で取り込まれている）`);
      const cs = chunksByDoc.get(d.id) ?? [];
      e.chunks.forEach((x, i) => {
        const c = cs[i];
        if (!c) return;
        if (c.chunk_index !== x.index || c.section_title !== x.sectionTitle) out.push(`${e.sourceKey}#${i}: 見出し DB=${c.section_title} 期待=${x.sectionTitle}`);
        else if (c.content !== x.content) out.push(`${e.sourceKey}#${i}: 本文が一致しない`);
      });
      return out;
    }),
  );

  check(
    "C06",
    "ページ番号が期待どおり（Word は NULL）",
    found.flatMap(({ e, d }) =>
      e.chunks.flatMap((x, i) => {
        const c = (chunksByDoc.get(d.id) ?? [])[i];
        return c && (c.page_start !== x.pageStart || c.page_end !== x.pageEnd)
          ? [`${e.sourceKey}#${i}: DB=${c.page_start}-${c.page_end} 期待=${x.pageStart}-${x.pageEnd}`]
          : [];
      }),
    ),
  );

  check(
    "C07",
    `チャンクが${DEFAULT_CHUNK_OPTIONS.maxChars}文字以下で、定型文を含まない`,
    chunks.flatMap((c) => [
      ...(c.content.length > DEFAULT_CHUNK_OPTIONS.maxChars ? [`${c.document_id}#${c.chunk_index}: ${c.content.length}文字`] : []),
      ...(c.content.split("\n").some((l) => isBoilerplate(l)) ? [`${c.document_id}#${c.chunk_index}: 定型文を含む`] : []),
    ]),
  );

  check(
    "C08",
    `メタデータ（機密度・客先・作成年・モデル=${opts.expectModel}・パイプライン版=${PIPELINE_VERSION}）`,
    found.flatMap(({ e, d }) => {
      const m = d.metadata ?? {};
      const want: Record<string, unknown> = {
        confidentiality: e.header.confidentiality ?? null,
        customer: e.header.customer ?? null,
        created_year: e.header.createdYear ?? null,
        embedding_model: opts.expectModel,
        pipeline_version: PIPELINE_VERSION,
      };
      return Object.entries(want)
        .filter(([k, v]) => (m[k] ?? null) !== v)
        .map(([k, v]) => `${e.sourceKey}: ${k} DB=${JSON.stringify(m[k] ?? null)} 期待=${JSON.stringify(v)}`);
    }),
  );

  const vecProblems: string[] = [];
  const distinct = new Set<string>();
  for (const c of chunks) {
    const v = c.embedding;
    const where = `${c.document_id}#${c.chunk_index}`;
    if (v.length !== EMBEDDING_DIMENSIONS) vecProblems.push(`${where}: ${v.length}次元`);
    else if (!v.every(Number.isFinite)) vecProblems.push(`${where}: 数値でない要素`);
    else {
      const norm = Math.hypot(...v);
      if (Math.abs(norm - 1) > NORM_TOLERANCE) vecProblems.push(`${where}: ノルム ${norm.toFixed(4)}`);
    }
    distinct.add(v.slice(0, 16).join(","));
  }
  if (chunks.length > 1 && distinct.size < chunks.length) vecProblems.push(`同一のベクトルがある（${chunks.length}件中 ${distinct.size}種類）`);
  check("C09", `Embedding が ${EMBEDDING_DIMENSIONS} 次元・正規化済み・すべて異なる`, vecProblems);

  const latest = runs[0];
  const staleRunning = runs.filter((r) => r.status === "running" && now() - Date.parse(r.started_at) > DEFAULT_STALE_RUN_MS);
  check(
    "C10",
    "最新の取り込み実行が成功し、止まったままの実行がない",
    [
      ...(!latest ? ["実行履歴がない"] : latest.status !== "succeeded" ? [`最新の実行 ${latest.id} の状態=${latest.status}${latest.error ? `（${latest.error}）` : ""}`] : []),
      ...(latest && latest.docs_failed > 0 ? [`最新の実行で ${latest.docs_failed} 件失敗`] : []),
      ...staleRunning.map((r) => `${r.id} が30分以上「実行中」のまま`),
    ],
  );

  const ingestedIds = new Set(audits.filter((a) => a.action === "ingest").flatMap((a) => a.document_ids));
  check(
    "C11",
    "監査ログ: 各文書の取り込み記録があり、最新の実行にエラー記録がない",
    [
      ...found.filter(({ d }) => !ingestedIds.has(d.id)).map(({ e }) => `${e.sourceKey}: ingest の監査ログがない`),
      ...(latest
        ? audits.filter((a) => a.action === "ingest_error" && a.metadata?.run_id === latest.id).map((a) => `最新の実行のエラー: ${String(a.metadata?.code)} ${String(a.metadata?.source_key)}`)
        : []),
    ],
  );

  check("C12", "未認証（Publishable Key）ではどのテーブルも読めない", anonReadable.map((t) => `${t} が読める`));

  return results;
}

export function formatResults(results: CheckResult[]): { text: string; failed: number; warned: number } {
  const icon = { pass: "✅", fail: "❌", warn: "⚠️ " } as const;
  const lines = results.flatMap((r) => [`${icon[r.level]} ${r.id} ${r.title}`, ...r.details.slice(0, 10).map((d) => `     - ${d}`), ...(r.details.length > 10 ? [`     - ほか ${r.details.length - 10} 件`] : [])]);
  const failed = results.filter((r) => r.level === "fail").length;
  const warned = results.filter((r) => r.level === "warn").length;
  lines.push("", `結果: 成功 ${results.length - failed - warned} / 失敗 ${failed} / 警告 ${warned}（全 ${results.length} 項目）`);
  return { text: lines.join("\n"), failed, warned };
}
