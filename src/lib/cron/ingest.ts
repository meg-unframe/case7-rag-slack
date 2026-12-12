import { timingSafeEqual } from "node:crypto";
import type { SharePointSyncResult } from "@/lib/sharepoint/sync";

/**
 * Cron の受け口（GET /api/cron/ingest）の判定と実行。Route Handler から切り離してテストできるようにする。
 *
 *  1. CRON_SECRET が未設定なら 503（受け口を無効のままにする。外部 API・DB には触れない）
 *  2. Authorization: Bearer <CRON_SECRET> が一致しなければ 401（定数時間で比較。理由は返さない）
 *  3. 取り込みに必要な設定（Supabase・Embedding・SharePoint）が無ければ 503（不足しているグループ名はサーバーのログにだけ出す）
 *  4. 実行時間の上限の手前（budgetMs）で新しい処理を止める deadline を渡して、差分取り込みを実行
 *  5. 結果は件数だけを返す（文書名・本文・設定値は返さない）。想定外のエラーは 500（詳細はサーバーのログ）
 */
export type CronIngestDeps = {
  /** CRON_SECRET（未設定なら undefined） */
  cronSecret: string | undefined;
  /** 取り込みに必要な設定のうち不足しているグループ名 */
  missingConfig: () => string[];
  /** 差分取り込みの実行（deadline: この時刻を過ぎたら新しい処理を始めない） */
  run: (deadline: number) => Promise<SharePointSyncResult>;
  now?: () => number;
  /** 実行時間の予算（ms）。関数の上限より短くし、後片付け（実行履歴の記録）の時間を残す */
  budgetMs?: number;
  log?: (message: string) => void;
};

export type CronResponse = { status: number; body: Record<string, unknown> };

/** Vercel の関数の上限（route の maxDuration = 300秒）に対し、新しい処理を始めるのは 240秒まで */
export const DEFAULT_CRON_BUDGET_MS = 240_000;

export function bearerMatches(authorization: string | null, secret: string): boolean {
  if (!authorization) return false;
  const m = /^Bearer (.+)$/.exec(authorization);
  if (!m) return false;
  const a = Buffer.from(m[1]);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function handleCronIngest(authorization: string | null, deps: CronIngestDeps): Promise<CronResponse> {
  const log = deps.log ?? (() => {});
  const now = deps.now ?? Date.now;

  if (!deps.cronSecret) {
    log("CRON_SECRET が未設定のため Cron の取り込みを実行しない");
    return { status: 503, body: { status: "not_configured" } };
  }
  if (!bearerMatches(authorization, deps.cronSecret)) {
    return { status: 401, body: { status: "unauthorized" } };
  }
  const missing = deps.missingConfig();
  if (missing.length) {
    log(`設定未完了: ${missing.join(",")}`);
    return { status: 503, body: { status: "not_configured" } };
  }

  const started = now();
  try {
    const r = await deps.run(started + (deps.budgetMs ?? DEFAULT_CRON_BUDGET_MS));
    const body = {
      status: r.stats.docs_failed || r.downloadFailed ? "completed_with_errors" : "ok",
      run_id: r.runId,
      listed: r.listed,
      unchanged: r.unchanged,
      downloaded: r.downloaded,
      ingested: r.stats.docs_ingested,
      skipped: r.stats.docs_skipped,
      failed: r.stats.docs_failed,
      deferred: r.deferred,
      download_failed: r.downloadFailed,
      unsupported: r.unsupported,
      missing_in_source: r.missingInSource,
      elapsed_ms: now() - started,
    };
    log(`取り込み完了: ${JSON.stringify(body)}`);
    return { status: 200, body };
  } catch (e) {
    log(`取り込みに失敗: ${(e as Error).name}: ${(e as Error).message}`);
    return { status: 500, body: { status: "error" } };
  }
}
