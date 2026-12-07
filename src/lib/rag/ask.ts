import type { Embedder } from "@/lib/embedding";
import { normalizeText } from "@/lib/text/normalize";
import { generateAnswer, type AnswerConfig, type ClaudeClient } from "./answer";
import type { RagStore } from "./store";
import {
  ACCESS_DENIED_MESSAGE,
  ERROR_MESSAGE,
  NO_ANSWER_MESSAGE,
  rateLimitMessage,
  type Actor,
  type ConversationTurn,
  type RateLimit,
  type SearchFilters,
  type SearchHit,
  type Source,
} from "./types";

/**
 * 質問 → 出典付き回答（Web・Slack 共通）
 *
 *  0. 利用回数の判定（1人あたり1分・1日の上限）。超過時は Embedding・Claude を呼ばずに終了（超過は監査ログに error で記録）
 *  1. 質問を正規化（取り込みと同じ NFKC 等）
 *  2. Embedding（失敗は監査ログに error を記録）
 *  3. 検索と検索ログを1トランザクションで保存（部署別 RLS / Slack は DB が部署を決める）
 *     ログを保存できなければ例外 → 回答しない
 *  4. 該当なし①: しきい値以上のチャンクが0件 → Claude を呼ばずに「該当なし」
 *  5. Claude で出典付き要約 → 該当なし②: 出典付きの文が0件 → 「該当なし」
 *  6. 回答ログを保存してから返す。保存に失敗したら例外 → 回答を返さない
 */
export const MAX_QUERY_CHARS = 1000;

export type AskInput = {
  query: string;
  actor: Actor;
  filters?: SearchFilters;
  /** 検索（Embedding）に使う質問。省略時は query。Slack の追加質問では「直前の質問 + 今回の質問」 */
  retrievalQuery?: string;
  /** Claude に渡す過去のやり取り（同一スレッド・同一利用者のみ） */
  history?: ConversationTurn[];
  /** 検索ログ・回答ログに追加で残す情報（イベント ID 等。本文は入れない） */
  logMetadata?: Record<string, unknown>;
};

export type AskDeps = {
  store: RagStore;
  embedder: Embedder;
  claude: ClaudeClient;
  answer: AnswerConfig;
  matchCount: number;
  threshold: number;
  /** 利用回数の上限（必須: 指定漏れで制限が外れないように） */
  rateLimit: RateLimit;
  now?: () => number;
};

export type AskResult =
  | { status: "answer"; message: string; sources: Source[]; hits: SearchHit[]; searchLogId: number; answerLogId: number }
  | { status: "no_answer"; message: string; reason: "no_hits" | "no_citations"; hits: SearchHit[]; searchLogId: number; answerLogId: number }
  | { status: "access_denied"; message: string; searchLogId: number }
  | { status: "rate_limited"; message: string; limit: "per_minute" | "per_day"; retryAfterSeconds: number; logId: number }
  | { status: "error"; message: string; searchLogId?: number; answerLogId?: number };

export class AskInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AskInputError";
  }
}

export async function askQuestion(input: AskInput, deps: AskDeps): Promise<AskResult> {
  const now = deps.now ?? Date.now;
  const started = now();
  const query = normalizeText(input.query);
  if (!query) throw new AskInputError("質問を入力してください");
  if (query.length > MAX_QUERY_CHARS) throw new AskInputError(`質問は${MAX_QUERY_CHARS}文字以内で入力してください`);

  // 利用回数の判定（外部 AI API を呼ぶ前）。判定・記録に失敗したら例外 = 何も呼ばない
  const quota = await deps.store.consumeQuota(input.actor, query, deps.rateLimit);
  if (!quota.allowed) {
    return {
      status: "rate_limited",
      message: rateLimitMessage(deps.rateLimit, quota.retryAfterSeconds),
      limit: quota.limit,
      retryAfterSeconds: quota.retryAfterSeconds,
      logId: quota.logId,
    };
  }

  const retrievalQuery = input.retrievalQuery ? normalizeText(input.retrievalQuery) : query;
  const logMetadata = { ...(input.logMetadata ?? {}), ...(retrievalQuery !== query ? { retrieval_query: retrievalQuery } : {}) };

  let embedding: number[];
  try {
    [embedding] = await deps.embedder.embed([retrievalQuery]);
  } catch (e) {
    await deps.store.logFailure(input.actor, query, "embedding", (e as Error).message);
    return { status: "error", message: ERROR_MESSAGE };
  }

  // 検索 + 検索ログ（同一トランザクション）。失敗時は例外をそのまま上げる（回答しない）
  const search = await deps.store.searchAndLog(input.actor, {
    query,
    embedding,
    matchCount: deps.matchCount,
    threshold: deps.threshold,
    filters: input.filters ?? {},
    extraMetadata: Object.keys(logMetadata).length ? logMetadata : undefined,
  });
  if (search.status === "access_denied") return { status: "access_denied", message: ACCESS_DENIED_MESSAGE, searchLogId: search.logId };

  const hits = search.results;
  const baseMeta = {
    ...logMetadata,
    match_count: deps.matchCount,
    threshold: deps.threshold,
    retrieved: hits.length,
    history_turns: input.history?.length ?? 0,
  };

  // 該当なし①: 根拠になりうるチャンクがない → Claude を呼ばない
  if (hits.length === 0) {
    const answerLogId = await deps.store.logAnswer({
      searchLogId: search.logId,
      action: "no_answer",
      answer: NO_ANSWER_MESSAGE,
      citedChunkIds: [],
      latencyMs: now() - started,
      metadata: { ...baseMeta, reason: "no_hits" },
    });
    return { status: "no_answer", message: NO_ANSWER_MESSAGE, reason: "no_hits", hits, searchLogId: search.logId, answerLogId };
  }

  let result;
  try {
    result = await generateAnswer(deps.claude, query, hits, deps.answer, input.history);
  } catch (e) {
    const answerLogId = await deps.store.logAnswer({
      searchLogId: search.logId,
      action: "error",
      answer: ERROR_MESSAGE,
      citedChunkIds: [],
      latencyMs: now() - started,
      metadata: { ...baseMeta, stage: "claude", message: (e as Error).message, status: (e as { status?: number }).status ?? null },
    });
    return { status: "error", message: ERROR_MESSAGE, searchLogId: search.logId, answerLogId };
  }

  const meta = { ...baseMeta, ...result.meta };
  if (result.kind === "failed") {
    const answerLogId = await deps.store.logAnswer({
      searchLogId: search.logId,
      action: "error",
      answer: ERROR_MESSAGE,
      citedChunkIds: [],
      latencyMs: now() - started,
      metadata: { ...meta, stage: "claude", reason: result.reason },
    });
    return { status: "error", message: ERROR_MESSAGE, searchLogId: search.logId, answerLogId };
  }
  if (result.kind === "no_answer") {
    const answerLogId = await deps.store.logAnswer({
      searchLogId: search.logId,
      action: "no_answer",
      answer: NO_ANSWER_MESSAGE,
      citedChunkIds: [],
      latencyMs: now() - started,
      metadata: { ...meta, reason: "no_citations", dropped_uncited_blocks: result.droppedUncitedBlocks },
    });
    return { status: "no_answer", message: NO_ANSWER_MESSAGE, reason: "no_citations", hits, searchLogId: search.logId, answerLogId };
  }

  // 回答ログを保存できてから回答を返す
  const answerLogId = await deps.store.logAnswer({
    searchLogId: search.logId,
    action: "answer",
    answer: result.text,
    citedChunkIds: result.citedChunkIds,
    latencyMs: now() - started,
    metadata: { ...meta, dropped_uncited_blocks: result.droppedUncitedBlocks, sources: result.sources.length },
  });
  return { status: "answer", message: result.text, sources: result.sources, hits, searchLogId: search.logId, answerLogId };
}
