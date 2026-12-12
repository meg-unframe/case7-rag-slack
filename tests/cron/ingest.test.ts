import { describe, expect, it } from "vitest";
import { bearerMatches, DEFAULT_CRON_BUDGET_MS, handleCronIngest, type CronIngestDeps } from "@/lib/cron/ingest";
import type { SharePointSyncResult } from "@/lib/sharepoint/sync";

const SECRET = "cron-secret-0123456789abcdef";

const result = (over: Partial<SharePointSyncResult> = {}): SharePointSyncResult => ({
  runId: "run-1",
  listed: 4,
  unchanged: 2,
  downloaded: 2,
  stats: { docs_seen: 2, docs_ingested: 2, docs_skipped: 0, docs_failed: 0 },
  deferred: 0,
  downloadFailed: 0,
  unsupported: 0,
  missingInSource: 0,
  results: [{ name: "秘密の文書名.pdf", status: "ingested", documentId: "d1", chunks: 5, department: "it" }],
  ...over,
});

function deps(over: Partial<CronIngestDeps> = {}) {
  const runs: number[] = [];
  const logs: string[] = [];
  const d: CronIngestDeps = {
    cronSecret: SECRET,
    missingConfig: () => [],
    run: async (deadline) => (runs.push(deadline), result()),
    now: () => 1_000,
    log: (m) => logs.push(m),
    ...over,
  };
  return { d, runs, logs };
}

describe("Cron の受け口（GET /api/cron/ingest）", () => {
  it("CRON_SECRET が未設定なら 503 で、取り込みを実行しない", async () => {
    const { d, runs } = deps({ cronSecret: undefined });
    expect(await handleCronIngest(`Bearer ${SECRET}`, d)).toEqual({ status: 503, body: { status: "not_configured" } });
    expect(runs).toHaveLength(0);
  });

  it("Authorization が無い・違う・形式が違う場合は 401 で、取り込みを実行しない", async () => {
    for (const h of [null, "", `Bearer ${SECRET}x`, `Bearer ${SECRET.slice(0, -1)}`, SECRET, `Basic ${SECRET}`, `bearer ${SECRET}`]) {
      const { d, runs } = deps();
      expect(await handleCronIngest(h, d)).toEqual({ status: 401, body: { status: "unauthorized" } });
      expect(runs).toHaveLength(0);
    }
  });

  it("取り込みに必要な設定が無ければ 503。不足しているグループ名は応答に含めず、ログにだけ出す", async () => {
    const { d, runs, logs } = deps({ missingConfig: () => ["sharepoint"] });
    const r = await handleCronIngest(`Bearer ${SECRET}`, d);
    expect(r).toEqual({ status: 503, body: { status: "not_configured" } });
    expect(runs).toHaveLength(0);
    expect(logs).toEqual(["設定未完了: sharepoint"]);
  });

  it("正しい秘密の値なら取り込みを実行し、件数だけを返す（文書名は返さない）。期限は開始時刻 + 予算", async () => {
    const { d, runs } = deps();
    const r = await handleCronIngest(`Bearer ${SECRET}`, d);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: "ok", run_id: "run-1", listed: 4, unchanged: 2, downloaded: 2, ingested: 2, failed: 0, deferred: 0 });
    expect(JSON.stringify(r.body)).not.toContain("秘密の文書名");
    expect(runs).toEqual([1_000 + DEFAULT_CRON_BUDGET_MS]);
  });

  it("失敗した文書・ダウンロード失敗があれば completed_with_errors", async () => {
    const { d } = deps({ run: async () => result({ stats: { docs_seen: 2, docs_ingested: 1, docs_skipped: 0, docs_failed: 1 } }) });
    expect((await handleCronIngest(`Bearer ${SECRET}`, d)).body.status).toBe("completed_with_errors");
    const { d: d2 } = deps({ run: async () => result({ downloadFailed: 1 }) });
    expect((await handleCronIngest(`Bearer ${SECRET}`, d2)).body.status).toBe("completed_with_errors");
  });

  it("想定外のエラーは 500。エラーの詳細は応答に含めず、ログにだけ出す", async () => {
    const { d, logs } = deps({ run: async () => { throw new Error("db down: detail"); } });
    const r = await handleCronIngest(`Bearer ${SECRET}`, d);
    expect(r).toEqual({ status: 500, body: { status: "error" } });
    expect(logs.at(-1)).toContain("db down: detail");
  });

  it("秘密の値の比較", () => {
    expect(bearerMatches(`Bearer ${SECRET}`, SECRET)).toBe(true);
    expect(bearerMatches(`Bearer  ${SECRET}`, SECRET)).toBe(false);
    expect(bearerMatches(null, SECRET)).toBe(false);
  });
});
