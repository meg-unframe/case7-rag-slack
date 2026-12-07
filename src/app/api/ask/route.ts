import { NextResponse } from "next/server";
import { authorizeRequest } from "@/lib/auth/session";
import { ASK_REQUIRED_GROUPS, missingConfig } from "@/lib/config";
import { productionAskDeps } from "@/lib/rag/deps";
import { askPreflight, handleAsk } from "@/lib/rag/http";

export async function POST(request: Request) {
  const auth = await authorizeRequest();
  if (!auth.ok) return NextResponse.json({ status: "unauthorized", message: auth.reason }, { status: auth.status });

  // 外部 AI API のキーなどが未設定なら 503（質問を処理せず、利用回数も消費しない）
  const notReady = askPreflight(missingConfig(ASK_REQUIRED_GROUPS), (g) => console.error("[api/ask] 設定未完了:", g.join(",")));
  if (notReady) return NextResponse.json(notReady.body, { status: notReady.status });

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ status: "invalid_request", message: "リクエストの形式が正しくありません" }, { status: 400 });
  }
  const r = await handleAsk(body, auth.user.id, productionAskDeps(auth.supabase), (e) =>
    console.error("[api/ask]", e instanceof Error ? e.name : "Error", e instanceof Error ? e.message : ""),
  );
  return NextResponse.json(r.body, { status: r.status, headers: r.headers });
}
