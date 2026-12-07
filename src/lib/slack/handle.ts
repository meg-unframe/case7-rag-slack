import { parseEnvelope, type SlackQuestionEvent } from "./events";
import type { SlackStore } from "./store";
import { verifySlackSignature } from "./verify";

/**
 * Slack Events API の受け口（3秒以内の ACK）。
 * ここで行うのは「署名検証 → 解析 → 重複チェック（DB 1行）→ 非同期処理の予約」だけ。
 * Embedding・検索・Claude・Slack への投稿は schedule() に渡し、応答を返した後に実行する（Next.js の after()）。
 */
export type HandleDeps = {
  signingSecret: string;
  store: Pick<SlackStore, "claim">;
  /** 応答後に実行する処理を予約する（本番は next/server の after） */
  schedule: (task: () => Promise<void>) => void;
  process: (e: SlackQuestionEvent) => Promise<void>;
  nowSeconds?: number;
  log?: (message: string) => void;
};

export type HandleResult = { status: number; body: string; contentType: "application/json" | "text/plain" };

const text = (status: number, body: string): HandleResult => ({ status, body, contentType: "text/plain" });

export async function handleSlackRequest(req: { rawBody: string; headers: { get(name: string): string | null } }, deps: HandleDeps): Promise<HandleResult> {
  const verified = verifySlackSignature({
    rawBody: req.rawBody,
    timestamp: req.headers.get("x-slack-request-timestamp"),
    signature: req.headers.get("x-slack-signature"),
    secret: deps.signingSecret,
    nowSeconds: deps.nowSeconds,
  });
  if (!verified.ok) {
    deps.log?.(`署名検証に失敗: ${verified.reason}`);
    return text(401, "invalid signature");
  }

  let body: unknown;
  try {
    body = JSON.parse(req.rawBody);
  } catch {
    return text(400, "invalid json");
  }

  const parsed = parseEnvelope(body);
  if (parsed.kind === "url_verification") {
    return { status: 200, body: JSON.stringify({ challenge: parsed.challenge }), contentType: "application/json" };
  }
  if (parsed.kind === "ignored") return text(200, "ok");

  let claim: "claimed" | "duplicate";
  try {
    claim = await deps.store.claim(parsed.event);
  } catch (e) {
    // 記録できなければ 500 を返し、Slack に再送させる（記録していないので二重処理にはならない）
    deps.log?.(`イベントの受け付けに失敗: ${(e as Error).message}`);
    return text(500, "temporary failure");
  }
  if (claim === "duplicate") return text(200, "duplicate");

  const event = parsed.event;
  deps.schedule(() => deps.process(event));
  return text(200, "ok");
}
