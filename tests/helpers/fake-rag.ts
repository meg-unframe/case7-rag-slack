import type { BetaMessage, ClaudeClient, MessagesCreateParams } from "@/lib/rag/answer";
import type { AnswerLog, RagStore, SearchParams } from "@/lib/rag/store";
import type { Actor, QuotaResult, RateLimit, SearchAndLogResult, SearchHit } from "@/lib/rag/types";

/** テスト用の SearchHit */
export function hit(i: number, over: Partial<SearchHit> = {}): SearchHit {
  return {
    chunk_id: `chunk-${i}`,
    document_id: `doc-${i}`,
    document_title: `文書${i}`,
    department_code: "hr",
    section_title: `${i}. 見出し`,
    content: `文書${i}の本文。数値は${i * 10}%。`,
    source_key: `doc${i}.pdf`,
    source_type: "pdf",
    source_url: null,
    page_start: i,
    page_end: i,
    customer: "架空社",
    created_year: "2025年",
    confidentiality: "社外秘",
    similarity: 0.9 - i * 0.1,
    ...over,
  };
}

type Block = { text: string; cite?: number[] };

/** Citations 付きの応答（BetaMessage）を作る */
export function claudeMessage(blocks: Block[], over: Partial<BetaMessage> = {}): BetaMessage {
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    content: blocks.map((b) => ({
      type: "text",
      text: b.text,
      citations: b.cite?.length
        ? b.cite.map((i) => ({ type: "char_location", cited_text: "引用", document_index: i, document_title: `t${i}`, start_char_index: 0, end_char_index: 2, file_id: null }))
        : null,
    })),
    stop_reason: "end_turn",
    stop_sequence: null,
    stop_details: null,
    usage: { input_tokens: 1200, output_tokens: 300 },
    ...over,
  } as unknown as BetaMessage;
}

/** 疑似 Claude クライアント（API は呼ばない）。送られたリクエストを記録する */
export function fakeClaude(reply: BetaMessage | ((p: MessagesCreateParams) => BetaMessage | Promise<BetaMessage>)) {
  const calls: MessagesCreateParams[] = [];
  const client: ClaudeClient = {
    beta: {
      messages: {
        async create(params) {
          calls.push(params);
          return typeof reply === "function" ? reply(params) : reply;
        },
      },
    },
  };
  return { client, calls };
}

/** メモリ上の RagStore。検索ログと回答ログの記録を DB と同じ規則で再現する */
export class MemoryRagStore implements RagStore {
  logs: { id: number; kind: "search" | "access_denied" | "answer" | "failure"; actor?: Actor; data: Record<string, unknown> }[] = [];
  hits: SearchHit[] = [];
  registered = true;
  failSearchLog = false;
  failAnswerLog = false;
  searches: SearchParams[] = [];
  /** 利用回数の記録（利用者ごとの許可した時刻）。DB の consume_query_quota と同じ規則 */
  quota = new Map<string, number[]>();
  quotaCalls = 0;
  failQuota = false;
  now = () => Date.now();
  private nextId = 1;

  async consumeQuota(actor: Actor, query: string, limit: RateLimit): Promise<QuotaResult> {
    this.quotaCalls++;
    if (this.failQuota) throw new Error("quota check failed");
    const key = actor.kind === "web" ? `web:${actor.userId}` : `slack:${actor.slackUserId}`;
    const t = this.now();
    const times = (this.quota.get(key) ?? []).filter((x) => x > t - 86_400_000);
    const lastMinute = times.filter((x) => x > t - 60_000);
    if (lastMinute.length >= limit.perMinute || times.length >= limit.perDay) {
      const perDay = times.length >= limit.perDay;
      const since = Math.min(...(perDay ? times : lastMinute));
      const retryAfterSeconds = Math.max(1, Math.ceil((since + (perDay ? 86_400_000 : 60_000) - t) / 1000));
      const id = this.nextId++;
      this.logs.push({ id, kind: "failure", actor, data: { query, stage: "rate_limit", reason: "rate_limited", limit: perDay ? "per_day" : "per_minute" } });
      return { allowed: false, limit: perDay ? "per_day" : "per_minute", retryAfterSeconds, logId: id };
    }
    times.push(t);
    this.quota.set(key, times);
    return { allowed: true };
  }

  async searchAndLog(actor: Actor, p: SearchParams): Promise<SearchAndLogResult> {
    this.searches.push(p);
    if (this.failSearchLog) throw new Error("audit write failed");
    const id = this.nextId++;
    if (!this.registered) {
      this.logs.push({ id, kind: "access_denied", actor, data: { query: p.query } });
      return { status: "access_denied", logId: id, results: [] };
    }
    const results = this.hits.filter((h) => h.similarity >= p.threshold).slice(0, p.matchCount);
    this.logs.push({ id, kind: "search", actor, data: { query: p.query, chunkIds: results.map((h) => h.chunk_id), filters: p.filters } });
    return { status: "ok", logId: id, results };
  }

  async logAnswer(log: AnswerLog): Promise<number> {
    if (this.failAnswerLog) throw new Error("answer log failed");
    const search = this.logs.find((l) => l.id === log.searchLogId && l.kind === "search");
    if (!search) throw new Error("search log not found");
    const retrieved = search.data.chunkIds as string[];
    if (!log.citedChunkIds.every((c) => retrieved.includes(c))) throw new Error("not retrieved");
    const id = this.nextId++;
    this.logs.push({ id, kind: "answer", data: { ...log } });
    return id;
  }

  async logFailure(actor: Actor, query: string, stage: string, message: string): Promise<void> {
    this.logs.push({ id: this.nextId++, kind: "failure", actor, data: { query, stage, message } });
  }
}
