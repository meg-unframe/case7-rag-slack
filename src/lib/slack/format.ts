import type { AskResult } from "@/lib/rag/ask";
import { NOT_CONFIGURED_MESSAGE } from "@/lib/config";
import { ERROR_MESSAGE, formatSource } from "@/lib/rag/types";

/** Slack の mrkdwn で制御文字になる & < > をエスケープ（文書由来の文字列がリンクやメンションにならないように） */
export function escapeMrkdwn(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export const PROGRESS_DM = "🔍 社内文書を検索しています…";
export const PROGRESS_CHANNEL = "🔍 社内文書を検索しています。回答は DM でお送りします。";
export const CHANNEL_DONE = "✅ 回答を DM でお送りしました。";
export const CHANNEL_FAILED = "⚠️ 回答できませんでした。詳しくは DM をご確認ください。";
export const INTERRUPTED_MESSAGE = "⚠️ 前回のご質問の処理が中断されました。お手数ですが、もう一度質問してください。";

/** DM に送る本文（回答・該当なし・部署未登録・エラー） */
export function formatDmReply(r: AskResult | { status: "fatal" } | { status: "not_configured" }, question?: string): string {
  const head = question ? `> ${escapeMrkdwn(question).replace(/\n/g, "\n> ")}\n\n` : "";
  switch (r.status) {
    case "answer": {
      const sources = r.sources.map((s) => `[${s.n}] ${escapeMrkdwn(formatSource(s))}`).join("\n");
      return `${head}${escapeMrkdwn(r.message)}\n\n*出典*\n${sources}`;
    }
    case "no_answer":
    case "access_denied":
    case "rate_limited":
    case "error":
      return `${head}${escapeMrkdwn(r.message)}`;
    case "fatal":
      return `${head}${ERROR_MESSAGE}`;
    case "not_configured":
      return `${head}${NOT_CONFIGURED_MESSAGE}`;
  }
}
