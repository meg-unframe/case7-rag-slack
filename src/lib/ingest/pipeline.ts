import { createHash } from "node:crypto";
import { basename, extname } from "node:path";
import type { DepartmentCode } from "@/lib/departments";
import type { Embedder } from "@/lib/embedding";
import { isBoilerplate } from "./boilerplate";
import { buildChunks } from "./chunk";
import { extractDocx } from "./extract-docx";
import { extractPdf } from "./extract-pdf";
import { parseHeader } from "./header";
import { mapWithConcurrency } from "@/lib/concurrency";
import type { IngestStore, RunSource, RunStats } from "./store";
import {
  DEFAULT_CHUNK_OPTIONS,
  IngestError,
  type Chunk,
  type ChunkOptions,
  type DocumentHeader,
  type ExtractedDocument,
  type SourceType,
} from "./types";

/** 抽出・チャンキングのロジックを変えたら上げる（同一ファイルでも再取り込みさせるため） */
export const PIPELINE_VERSION = 1;
export const MAX_FILE_BYTES = 20 * 1024 * 1024;

const EXTENSIONS: Record<string, SourceType> = { ".pdf": "pdf", ".docx": "docx" };

export type PreparedDocument = {
  sourceKey: string;
  sourceType: SourceType;
  title: string;
  header: DocumentHeader;
  chunks: Chunk[];
  contentHash: string;
  pageCount: number | null;
  excludedBoilerplate: number;
};

export type PrepareOptions = {
  explicitDepartment?: DepartmentCode;
  chunkOptions?: ChunkOptions;
};

export function sourceTypeOf(fileName: string): SourceType {
  const ext = extname(fileName).toLowerCase();
  const t = EXTENSIONS[ext];
  if (!t) {
    throw new IngestError(
      "UNSUPPORTED_TYPE",
      ext === ".doc" ? "旧形式 .doc は非対応です（.docx に変換してください）" : `非対応の形式です: ${ext || "(拡張子なし)"}`,
    );
  }
  return t;
}

export function contentHash(data: Uint8Array, chunkOptions: ChunkOptions): string {
  return createHash("sha256")
    .update(data)
    .update(`|pipeline=${PIPELINE_VERSION}|${JSON.stringify(chunkOptions)}`)
    .digest("hex");
}

/** ファイル → チャンク（API・DB は使わない） */
export async function prepareDocument(fileName: string, data: Uint8Array, opts: PrepareOptions = {}): Promise<PreparedDocument> {
  const sourceType = sourceTypeOf(fileName);
  if (data.byteLength > MAX_FILE_BYTES) {
    throw new IngestError("FILE_TOO_LARGE", `ファイルが大きすぎます（上限 ${MAX_FILE_BYTES / 1024 / 1024}MB）`);
  }
  const chunkOptions = opts.chunkOptions ?? DEFAULT_CHUNK_OPTIONS;
  const hash = contentHash(data, chunkOptions); // 抽出前に計算（抽出側でバッファが変化しても影響しない）
  const extracted: ExtractedDocument = sourceType === "pdf" ? await extractPdf(data) : await extractDocx(data);
  const { header, headerIndex } = parseHeader(extracted.blocks, { explicitDepartment: opts.explicitDepartment });

  const titleBlock = extracted.blocks.find((b) => b.kind === "title");
  const title = titleBlock?.text ?? basename(fileName, extname(fileName));

  let excludedBoilerplate = 0;
  const bodyBlocks = extracted.blocks.filter((b, i) => {
    if (b === titleBlock || i === headerIndex) return false;
    if (isBoilerplate(b.text)) {
      excludedBoilerplate++;
      return false;
    }
    return true;
  });

  const chunks = buildChunks(bodyBlocks, { title, customer: header.customer }, chunkOptions);
  if (chunks.length === 0) throw new IngestError("NO_TEXT", "本文が空のため取り込めません");

  return {
    sourceKey: basename(fileName),
    sourceType,
    title,
    header,
    chunks,
    contentHash: hash,
    pageCount: extracted.pageCount,
    excludedBoilerplate,
  };
}

/**
 * 取り込む1ファイル。
 * sourceKey: documents.source_key に使う一意キー（省略時はファイル名）。SharePoint では「sharepoint:<driveItem id>」とし、
 *            ファイル名の変更・移動があっても同じ文書として扱う。
 */
export type FileInput = { name: string; data: Uint8Array; sourceUrl?: string | null; modifiedAt?: string | null; sourceKey?: string };

export type FileResult =
  | { name: string; status: "ingested"; documentId: string; chunks: number; department: DepartmentCode }
  | { name: string; status: "skipped"; reason: string; deferred?: true }
  | { name: string; status: "failed"; code: string; message: string };

/** 教材 Step 3: 同時5リクエスト */
export const DEFAULT_CONCURRENCY = 5;
/** 「実行中」のままこの時間を過ぎた実行は、中断されたものとみなす */
export const DEFAULT_STALE_RUN_MS = 30 * 60 * 1000;

export type IngestDeps = {
  store: IngestStore;
  embedder: Embedder;
  trigger: "cron" | "manual" | "cli";
  source?: RunSource;
  force?: boolean;
  /** 同時に処理する文書数（= 同時に発生する Embedding リクエスト数の上限） */
  concurrency?: number;
  staleRunMs?: number;
  /** 進捗記録の失敗など、取り込み自体は続ける警告 */
  onWarning?: (message: string) => void;
  /**
   * true を返したら、まだ始めていない文書を処理せず「次回に持ち越し」（skipped + deferred）にする。
   * Cron など実行時間に上限がある環境で、上限の手前で安全に止めるため。処理中の文書は最後まで処理する。
   */
  shouldStop?: () => boolean;
} & PrepareOptions;

/**
 * 複数ファイルを最大 concurrency 件ずつ並列に取り込む。
 *
 * 進捗と再開（案A: マイグレーションなし）
 *  - 1件終わるごとに ingestion_runs の件数を更新する（途中経過が残る）
 *  - 開始時、同じ取り込み元で「実行中」のまま staleRunMs を過ぎた実行を失敗（中断）扱いにする
 *  - 再開は、取り込み済み文書を content_hash でスキップすることで行う（完了済みは Embedding を作らない）
 */
export async function ingestFiles(
  files: FileInput[],
  deps: IngestDeps,
): Promise<{ runId: string; stats: RunStats; results: FileResult[]; staleRunsMarked: number }> {
  const { store } = deps;
  const source = deps.source ?? "local";
  const channel = deps.trigger === "cron" ? "cron" : "cli";
  const concurrency = deps.concurrency ?? DEFAULT_CONCURRENCY;
  const warn = deps.onWarning ?? (() => {});

  const staleRunsMarked = await store.markStaleRuns(source, deps.staleRunMs ?? DEFAULT_STALE_RUN_MS);
  const runId = await store.startRun(deps.trigger, source);
  const stats: RunStats = { docs_seen: files.length, docs_ingested: 0, docs_skipped: 0, docs_failed: 0 };

  // 進捗の書き込みは直列化する（並列に書くと古い件数で上書きされうるため）
  let progress = store.updateRunProgress(runId, { ...stats }).catch((e) => warn(`進捗の記録に失敗: ${(e as Error).message}`));
  const recordProgress = () => {
    const snapshot = { ...stats };
    progress = progress.then(() =>
      store.updateRunProgress(runId, snapshot).catch((e) => warn(`進捗の記録に失敗: ${(e as Error).message}`)),
    );
  };

  try {
    const results = await mapWithConcurrency(files, concurrency, async (f): Promise<FileResult> => {
      if (deps.shouldStop?.()) {
        stats.docs_skipped++;
        recordProgress();
        return { name: f.name, status: "skipped", reason: "実行時間の上限に近づいたため次回に持ち越し", deferred: true };
      }
      const r = await ingestOne(f, runId, channel, deps);
      if (r.status === "ingested") stats.docs_ingested++;
      else if (r.status === "skipped") stats.docs_skipped++;
      else stats.docs_failed++;
      recordProgress();
      return r;
    });
    await progress;
    await store.finishRun(runId, stats);
    return { runId, stats, results, staleRunsMarked };
  } catch (e) {
    await progress;
    await store.finishRun(runId, stats, (e as Error).message).catch(() => {});
    throw e;
  }
}

/** 1文書の取り込み。文書単位の失敗は FileResult として返し、実行全体を止めるべきエラーだけ投げる */
async function ingestOne(f: FileInput, runId: string, channel: "cli" | "cron", deps: IngestDeps): Promise<FileResult> {
  const { store, embedder } = deps;
  let department: DepartmentCode | null = null;
  try {
    const doc = await prepareDocument(f.name, f.data, deps);
    department = doc.header.departmentCode;
    const sourceKey = f.sourceKey ?? doc.sourceKey;

    if (!deps.force && (await store.getContentHash(sourceKey)) === doc.contentHash) {
      await store.audit(
        { action: "ingest_skip", department_code: department, document_ids: [], metadata: { run_id: runId, source_key: sourceKey } },
        channel,
      );
      return { name: f.name, status: "skipped", reason: "内容に変更なし" };
    }

    // 二重登録の防止: 同じ内容の文書が別の source_key（例: 手元から取り込んだファイル名と SharePoint の ID）で登録済みなら取り込まない
    const duplicate = await store.findOtherByContentHash(doc.contentHash, sourceKey);
    if (duplicate) {
      await store.audit(
        {
          action: "ingest_skip",
          department_code: department,
          document_ids: [],
          metadata: { run_id: runId, source_key: sourceKey, reason: "duplicate_content", duplicate_of: duplicate.source_key, duplicate_document_id: duplicate.id },
        },
        channel,
      );
      return { name: f.name, status: "skipped", reason: `同じ内容の文書が登録済み（${duplicate.source_key}）` };
    }

    const vectors = await embedder.embed(doc.chunks.map((c) => c.embeddingText));
    let documentId: string;
    try {
      documentId = await store.replaceDocument(
        {
          department_code: department,
          title: doc.title,
          source_type: doc.sourceType,
          source_key: sourceKey,
          source_url: f.sourceUrl ?? null,
          content_hash: doc.contentHash,
          source_modified_at: f.modifiedAt ?? null,
          metadata: {
            customer: doc.header.customer ?? null,
            created_year: doc.header.createdYear ?? null,
            confidentiality: doc.header.confidentiality ?? null,
            department_label: doc.header.departmentLabel,
            page_count: doc.pageCount,
            excluded_boilerplate: doc.excludedBoilerplate,
            embedding_model: embedder.model,
            pipeline_version: PIPELINE_VERSION,
          },
        },
        doc.chunks.map((c, i) => ({
          chunk_index: c.index,
          section_title: c.sectionTitle,
          content: c.content,
          token_count: null, // トークナイザ未導入のため概算値は保存しない
          page_start: c.pageStart,
          page_end: c.pageEnd,
          embedding: vectors[i],
        })),
      );
    } catch (e) {
      throw new IngestError("STORE_FAILED", (e as Error).message, { cause: e });
    }

    await store.audit(
      {
        action: "ingest",
        department_code: department,
        document_ids: [documentId],
        metadata: { run_id: runId, source_key: sourceKey, chunk_count: doc.chunks.length, embedding_model: embedder.model },
      },
      channel,
    );
    return { name: f.name, status: "ingested", documentId, chunks: doc.chunks.length, department };
  } catch (e) {
    if (!(e instanceof IngestError)) throw e; // 想定外のエラーは実行全体を止める
    if (e.code === "EMBEDDING_DIMENSION") throw e; // 設定誤り: 続けても全件失敗する
    await store.audit(
      {
        action: "ingest_error",
        department_code: department,
        document_ids: [],
        metadata: { run_id: runId, source_key: f.sourceKey ?? f.name, code: e.code, message: e.message },
      },
      channel,
    );
    return { name: f.name, status: "failed", code: e.code, message: e.message };
  }
}
