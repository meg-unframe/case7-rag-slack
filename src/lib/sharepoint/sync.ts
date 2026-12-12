import type { Embedder } from "@/lib/embedding";
import { ingestFiles, MAX_FILE_BYTES, type FileInput, type FileResult } from "@/lib/ingest/pipeline";
import type { IngestStore, RunStats, SourceStateReader } from "@/lib/ingest/store";
import type { DriveItem, GraphClient } from "./graph";

/**
 * SharePoint（ドキュメントライブラリ）からの差分取り込み。既存の取り込み処理（ingestFiles）をそのまま使う。
 *
 *  1. Graph でドライブ内のアイテムを一覧し、対象フォルダ配下の .pdf / .docx だけを残す
 *  2. DB の source_modified_at と SharePoint の lastModifiedDateTime を比べ、新規・更新されたファイルだけをダウンロードする
 *     （変更のないファイルはダウンロードも Embedding もしない）
 *  3. ingestFiles に source: "sharepoint"、source_key = "sharepoint:<driveItem id>"、出典 URL・更新日時を付けて渡す
 *     部署は既存どおり文書冒頭の「部署: ○○」だけで決める（推測しない。無ければその文書は失敗として記録）
 *  4. SharePoint から消えたファイルは「削除候補」として件数を返すだけで、DB からは削除しない（扱いは未決定）
 *
 * 実行時間の上限（Cron）への対策: deadline を過ぎたらダウンロードを打ち切り、まだ始めていない文書は「次回に持ち越し」にする。
 * 持ち越した文書は source_modified_at が更新されないため、次回の実行で再び対象になる。
 */
export const SHAREPOINT_KEY_PREFIX = "sharepoint:";
const SUPPORTED = /\.(pdf|docx)$/i;

export type SharePointSyncDeps = {
  graph: GraphClient;
  store: IngestStore & SourceStateReader;
  embedder: Embedder;
  trigger: "cron" | "manual" | "cli";
  /** 取り込むフォルダ（ドライブのルートからのパス。例: "/取り込み"）。省略時はドライブ全体 */
  folderPath?: string;
  /** 1回の実行で取り込む最大ファイル数（超えた分は次回） */
  maxFiles?: number;
  /** この時刻（ms）を過ぎたら新しい処理を始めない */
  deadline?: number;
  now?: () => number;
  concurrency?: number;
  onWarning?: (message: string) => void;
};

export type SharePointSyncResult = {
  runId: string;
  /** 対象フォルダ内の .pdf / .docx の数 */
  listed: number;
  /** 前回から変更がなく、ダウンロードしなかった数 */
  unchanged: number;
  /** ダウンロードした数 */
  downloaded: number;
  /** 取り込み処理の結果（ingestion_runs と同じ集計） */
  stats: RunStats;
  /** 上限（件数・時間）により次回に持ち越した数 */
  deferred: number;
  /** ダウンロードに失敗した数（次回に再試行される） */
  downloadFailed: number;
  /** 対象外（形式・サイズ）として飛ばした数 */
  unsupported: number;
  /** DB にあるが SharePoint から消えた（または対象フォルダ外に移動した）文書の数。削除はしない */
  missingInSource: number;
  results: FileResult[];
};

export const sharePointKey = (itemId: string) => `${SHAREPOINT_KEY_PREFIX}${itemId}`;

/** "/drives/{id}/root:/a/b" → "/a/b"、"/drives/{id}/root:" → "/" */
export function folderOf(item: DriveItem): string | null {
  if (!item.parentPath) return null;
  const i = item.parentPath.indexOf("root:");
  if (i < 0) return null;
  const p = decodeURIComponent(item.parentPath.slice(i + "root:".length));
  return p === "" ? "/" : p;
}

export function inFolder(item: DriveItem, folderPath?: string): boolean {
  const target = normalizeFolder(folderPath);
  if (target === "/") return true;
  const f = folderOf(item);
  return f !== null && (f === target || f.startsWith(`${target}/`));
}

function normalizeFolder(p?: string): string {
  const t = (p ?? "").trim().replace(/\/+$/, "");
  if (t === "" || t === "/") return "/";
  return t.startsWith("/") ? t : `/${t}`;
}

/** 更新日時を比べる（表記ゆれを避けるため時刻に直して比較）。DB に無い・どちらかが空なら「変更あり」 */
function isChanged(sourceModified: string | null, known: string | null | undefined): boolean {
  if (known === undefined || known === null || sourceModified === null) return true;
  const a = Date.parse(sourceModified);
  const b = Date.parse(known);
  return Number.isNaN(a) || Number.isNaN(b) || a !== b;
}

export async function syncSharePoint(deps: SharePointSyncDeps): Promise<SharePointSyncResult> {
  const now = deps.now ?? Date.now;
  const timeUp = () => deps.deadline !== undefined && now() >= deps.deadline;
  const warn = deps.onWarning ?? (() => {});

  const all = await deps.graph.listDriveItems();
  const live = all.filter((i) => i.isFile && !i.deleted && inFolder(i, deps.folderPath));
  const supported = live.filter((i) => SUPPORTED.test(i.name));
  let unsupported = live.length - supported.length;

  const known = await deps.store.listSourceModifiedAt(SHAREPOINT_KEY_PREFIX);
  const liveKeys = new Set(supported.map((i) => sharePointKey(i.id)));
  const missingInSource = [...known.keys()].filter((k) => !liveKeys.has(k)).length;
  if (missingInSource) warn(`SharePoint に無い文書が ${missingInSource} 件あります（削除はしていません）`);

  const changed = supported.filter((i) => isChanged(i.lastModifiedDateTime, known.get(sharePointKey(i.id))));
  const unchanged = supported.length - changed.length;
  const maxFiles = deps.maxFiles ?? Number.POSITIVE_INFINITY;

  const files: FileInput[] = [];
  let deferred = 0;
  let downloadFailed = 0;
  for (const item of changed) {
    if (files.length >= maxFiles || timeUp()) {
      deferred++;
      continue;
    }
    if (item.size !== null && item.size > MAX_FILE_BYTES) {
      unsupported++;
      warn(`サイズ上限を超えるため対象外: ${sharePointKey(item.id)}`);
      continue;
    }
    try {
      files.push({
        name: item.name,
        data: await deps.graph.download(item.id),
        sourceKey: sharePointKey(item.id),
        sourceUrl: item.webUrl,
        modifiedAt: item.lastModifiedDateTime,
      });
    } catch (e) {
      downloadFailed++;
      warn(`ダウンロードに失敗（次回に再試行）: ${sharePointKey(item.id)}: ${(e as Error).message}`);
    }
  }

  const r = await ingestFiles(files, {
    store: deps.store,
    embedder: deps.embedder,
    trigger: deps.trigger,
    source: "sharepoint",
    concurrency: deps.concurrency,
    onWarning: deps.onWarning,
    shouldStop: timeUp,
  });
  deferred += r.results.filter((x) => x.status === "skipped" && x.deferred).length;

  return {
    runId: r.runId,
    listed: supported.length,
    unchanged,
    downloaded: files.length,
    stats: r.stats,
    deferred,
    downloadFailed,
    unsupported,
    missingInSource,
    results: r.results,
  };
}
