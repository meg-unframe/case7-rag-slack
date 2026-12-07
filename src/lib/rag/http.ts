import { z } from "zod";
import { DEPARTMENTS, type DepartmentCode } from "@/lib/departments";
import { NOT_CONFIGURED_MESSAGE } from "@/lib/config";
import type { EnvGroup } from "@/lib/env";
import { askQuestion, AskInputError, MAX_QUERY_CHARS, type AskDeps, type AskResult } from "./ask";
import { formatSource } from "./types";

/**
 * POST /api/ask の本体（Route Handler から認証済みの利用者と依存関係を受け取る。テスト可能にするため分離）。
 * 監査ログの保存に失敗した場合は回答を含めずに 500 を返す。
 */
const deptCodes = DEPARTMENTS.map((d) => d.code) as [DepartmentCode, ...DepartmentCode[]];
const optionalText = z
  .string()
  .trim()
  .max(100)
  .transform((v) => v || undefined)
  .optional();

export const askRequestSchema = z.object({
  query: z.string().max(MAX_QUERY_CHARS * 2),
  filters: z
    .object({
      department: z.enum(deptCodes).optional().or(z.literal("").transform(() => undefined)),
      createdYear: optionalText,
      customer: optionalText,
    })
    .optional(),
});

export type AskResponseBody =
  | {
      status: AskResult["status"];
      message: string;
      sources?: { n: number; label: string; documentTitle: string; sectionTitle: string | null; pageStart: number | null; pageEnd: number | null }[];
      results?: { documentTitle: string; sectionTitle: string | null; pageStart: number | null; pageEnd: number | null; similarity: number; createdYear: string | null; customer: string | null }[];
    }
  | { status: "invalid_request" | "server_error" | "not_configured"; message: string };

export type AskHttpResult = { status: number; body: AskResponseBody; headers?: Record<string, string> };

/**
 * 設定の事前確認。必要な環境変数が揃っていなければ 503 を返す（質問の処理・利用回数の消費・外部 AI API の呼び出しをしない）。
 * 不足している設定の名前は利用者には返さず、onMissing（サーバーのログ）にだけ渡す。
 */
export function askPreflight(missing: EnvGroup[], onMissing?: (groups: EnvGroup[]) => void): AskHttpResult | null {
  if (missing.length === 0) return null;
  onMissing?.(missing);
  return { status: 503, body: { status: "not_configured", message: NOT_CONFIGURED_MESSAGE } };
}

export async function handleAsk(body: unknown, userId: string, deps: AskDeps, onError?: (e: unknown) => void): Promise<AskHttpResult> {
  const parsed = askRequestSchema.safeParse(body);
  if (!parsed.success) return { status: 400, body: { status: "invalid_request", message: "リクエストの形式が正しくありません" } };

  let r: AskResult;
  try {
    r = await askQuestion({ query: parsed.data.query, actor: { kind: "web", userId }, filters: parsed.data.filters }, deps);
  } catch (e) {
    if (e instanceof AskInputError) return { status: 400, body: { status: "invalid_request", message: e.message } };
    onError?.(e);
    // 検索ログ・回答ログを保存できなかった場合を含む。回答は返さない
    return { status: 500, body: { status: "server_error", message: "処理を完了できませんでした。時間をおいて再度お試しください。" } };
  }

  const results =
    "hits" in r
      ? r.hits.map((h) => ({
          documentTitle: h.document_title,
          sectionTitle: h.section_title,
          pageStart: h.page_start,
          pageEnd: h.page_end,
          similarity: h.similarity,
          createdYear: h.created_year,
          customer: h.customer,
        }))
      : undefined;
  switch (r.status) {
    case "answer":
      return {
        status: 200,
        body: {
          status: "answer",
          message: r.message,
          sources: r.sources.map((s) => ({ n: s.n, label: formatSource(s), documentTitle: s.documentTitle, sectionTitle: s.sectionTitle, pageStart: s.pageStart, pageEnd: s.pageEnd })),
          results,
        },
      };
    case "no_answer":
      return { status: 200, body: { status: "no_answer", message: r.message, results } };
    case "access_denied":
      return { status: 403, body: { status: "access_denied", message: r.message } };
    case "rate_limited":
      return { status: 429, body: { status: "rate_limited", message: r.message }, headers: { "Retry-After": String(r.retryAfterSeconds) } };
    case "error":
      return { status: 502, body: { status: "error", message: r.message } };
  }
}
