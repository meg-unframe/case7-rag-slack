import { handleCronIngest } from "@/lib/cron/ingest";
import { productionCronIngestDeps } from "@/lib/sharepoint/deps";

// Cron の受け口: SharePoint からの差分取り込み。Vercel Cron は GET で Authorization: Bearer <CRON_SECRET> を付けて呼ぶ。
// スケジュール（vercel.json の crons）は未設定。日時を決めてから追加する。
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300; // 新しい処理を始めるのは 240 秒まで（DEFAULT_CRON_BUDGET_MS）

export async function GET(request: Request) {
  const r = await handleCronIngest(
    request.headers.get("authorization"),
    productionCronIngestDeps((m) => console.error("[cron/ingest]", m)),
  );
  return Response.json(r.body, { status: r.status, headers: { "Cache-Control": "no-store" } });
}
