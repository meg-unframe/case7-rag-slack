import { after } from "next/server";
import { handleSlackRequest } from "@/lib/slack/handle";
import { processSlackEvent } from "@/lib/slack/process";
import { missingConfig } from "@/lib/config";
import { productionSlackDeps } from "@/lib/slack/deps";

// Slack Events API の受け口。署名検証・重複チェックだけを行って 3秒以内に 200 を返し、
// 検索・回答は after() で応答後に実行する。
export const runtime = "nodejs";
export const maxDuration = 120; // 応答後の処理（Embedding・検索・Claude・Slack 投稿）を含む上限（Vercel のプランの上限内で調整）

export async function POST(request: Request) {
  // 署名の検証と受け付けに必要な設定（Slack・Supabase）が無ければ 503。
  // 外部 AI API の設定だけが無い場合は 503 にしない（Slack は失敗が続くと再送・イベント購読の停止をするため）。
  // その場合は通常どおり ACK し、応答後の処理で AI を呼ばずに「設定未完了」を DM で案内する。
  let deps;
  try {
    deps = productionSlackDeps();
  } catch {
    console.error("[slack] 設定未完了:", missingConfig(["slack", "supabase"]).join(","));
    return new Response("not configured", { status: 503 });
  }
  const rawBody = await request.text(); // 署名検証のため、解析前の本文をそのまま使う
  const r = await handleSlackRequest(
    { rawBody, headers: request.headers },
    {
      signingSecret: deps.signingSecret,
      store: deps.store,
      schedule: (task) => after(task),
      process: async (e) => void (await processSlackEvent(e, deps.process)),
      log: (m) => console.error("[slack]", m),
    },
  );
  return new Response(r.body, { status: r.status, headers: { "Content-Type": r.contentType } });
}
