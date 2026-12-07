import type { SupabaseClient } from "@supabase/supabase-js";
import type { Actor, AnswerLogAction, QuotaResult, RateLimit, SearchAndLogResult, SearchFilters, SearchHit } from "./types";

/**
 * 検索と監査ログの保存先。
 *  - searchAndLog: 検索と検索ログを1トランザクションで保存（0004 の RPC）。ログを保存できなければ例外 = 結果は返らない
 *  - logAnswer   : 回答ログ（利用者情報は検索ログから DB が複写）。失敗したら例外 = 呼び出し側は回答を返さない
 *  - logFailure  : 検索より前の失敗（Embedding エラーなど）の記録
 */
export type SearchParams = {
  query: string;
  embedding: number[];
  matchCount: number;
  threshold: number;
  filters: SearchFilters;
  /** 検索ログに追加で残す情報（Slack のイベント ID・チャンネル・検索に使った質問など） */
  extraMetadata?: Record<string, unknown>;
};

export type AnswerLog = {
  searchLogId: number;
  action: AnswerLogAction;
  answer: string;
  citedChunkIds: string[];
  latencyMs: number;
  metadata: Record<string, unknown>;
};

export interface RagStore {
  /**
   * 利用回数の判定と記録（外部 AI API を呼ぶ前に必ず呼ぶ）。DB 内で利用者ごとに直列化するため同時リクエストでもすり抜けない。
   * 超過時は audit_logs に action = 'error'（reason = rate_limited）を記録して allowed = false を返す。
   */
  consumeQuota(actor: Actor, query: string, limit: RateLimit): Promise<QuotaResult>;
  searchAndLog(actor: Actor, p: SearchParams): Promise<SearchAndLogResult>;
  logAnswer(log: AnswerLog): Promise<number>;
  logFailure(actor: Actor, query: string, stage: string, message: string): Promise<void>;
}

export class RagStoreError extends Error {
  constructor(
    readonly operation: string,
    message: string,
  ) {
    super(`${operation}: ${message}`);
    this.name = "RagStoreError";
  }
}

const rpcArgs = (p: SearchParams) => ({
  p_query: p.query,
  p_query_embedding: JSON.stringify(p.embedding),
  p_match_count: p.matchCount,
  p_match_threshold: p.threshold,
  p_filter_department: p.filters.department ?? null,
  p_filter_created_year: p.filters.createdYear ?? null,
  p_filter_customer: p.filters.customer ?? null,
});

type RpcPayload = { status: "ok" | "access_denied"; log_id: number; results: SearchHit[] };

/**
 * Supabase 実装。
 *  - Web の検索はログインユーザーのクライアント（userClient）で search_and_log を呼ぶ → 部署別 RLS がそのまま効く
 *  - Slack の検索・回答ログ・失敗記録はサーバー専用クライアント（admin）で行う
 * 再試行はしない（監査ログの二重記録を避け、利用者には失敗として返す）。
 */
export class SupabaseRagStore implements RagStore {
  constructor(
    private readonly admin: SupabaseClient,
    private readonly userClient?: SupabaseClient,
  ) {}

  // Web の利用者 ID はサーバーが getUser() で検証したもの。関数は service_role 専用（利用者が上限を指定して回避できない）
  async consumeQuota(actor: Actor, query: string, limit: RateLimit): Promise<QuotaResult> {
    const { data, error } = await this.admin.rpc("consume_query_quota", {
      p_channel: actor.kind,
      p_user_id: actor.kind === "web" ? actor.userId : null,
      p_slack_user_id: actor.kind === "slack" ? actor.slackUserId : null,
      p_per_minute: limit.perMinute,
      p_per_day: limit.perDay,
      p_query: query,
    });
    if (error) throw new RagStoreError("consume_query_quota", error.message);
    return quotaFromJson(data as Record<string, unknown>);
  }

  async searchAndLog(actor: Actor, p: SearchParams): Promise<SearchAndLogResult> {
    let res;
    if (actor.kind === "web") {
      if (!this.userClient) throw new RagStoreError("search_and_log", "Web 検索にはログインユーザーのクライアントが必要です");
      res = await this.userClient.rpc("search_and_log", rpcArgs(p));
    } else {
      res = await this.admin.rpc("search_and_log_for_slack_user", {
        p_slack_user_id: actor.slackUserId,
        ...rpcArgs(p),
        p_extra_metadata: p.extraMetadata ?? null,
      });
    }
    if (res.error) throw new RagStoreError("search_and_log", res.error.message);
    const d = res.data as RpcPayload;
    return { status: d.status, logId: d.log_id, results: d.results };
  }

  async logAnswer(log: AnswerLog): Promise<number> {
    const { data, error } = await this.admin.rpc("log_answer", {
      p_search_log_id: log.searchLogId,
      p_action: log.action,
      p_answer: log.answer,
      p_cited_chunk_ids: log.citedChunkIds,
      p_latency_ms: log.latencyMs,
      p_metadata: log.metadata,
    });
    if (error) throw new RagStoreError("log_answer", error.message);
    return data as number;
  }

  async logFailure(actor: Actor, query: string, stage: string, message: string): Promise<void> {
    // 利用者・部署は profiles から引く（呼び出し側の申告は使わない）
    const key = actor.kind === "web" ? { col: "user_id", val: actor.userId } : { col: "slack_user_id", val: actor.slackUserId };
    const { data: prof } = await this.admin.from("profiles").select("id,user_id,slack_user_id,department_code").eq(key.col, key.val).maybeSingle();
    const { error } = await this.admin.from("audit_logs").insert({
      channel: actor.kind,
      action: "error",
      profile_id: prof?.id ?? null,
      user_id: actor.kind === "web" ? actor.userId : (prof?.user_id ?? null),
      slack_user_id: actor.kind === "slack" ? actor.slackUserId : (prof?.slack_user_id ?? null),
      department_code: prof?.department_code ?? null,
      query,
      metadata: { stage, message },
    });
    if (error) throw new RagStoreError("log_failure", error.message);
  }
}

export function quotaFromJson(j: Record<string, unknown>): QuotaResult {
  if (j.allowed === true) return { allowed: true };
  return {
    allowed: false,
    limit: j.limit === "per_day" ? "per_day" : "per_minute",
    retryAfterSeconds: Number(j.retry_after_seconds ?? 60),
    logId: Number(j.log_id),
  };
}
