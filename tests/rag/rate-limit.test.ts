import { describe, expect, it } from "vitest";
import { fakeEmbedder, type Embedder } from "@/lib/embedding";
import { askQuestion, type AskDeps } from "@/lib/rag/ask";
import { handleAsk } from "@/lib/rag/http";
import { quotaFromJson } from "@/lib/rag/store";
import { rateLimitMessage } from "@/lib/rag/types";
import { CHANNEL_FAILED } from "@/lib/slack/format";
import { processSlackEvent } from "@/lib/slack/process";
import { claudeMessage, fakeClaude, hit, MemoryRagStore } from "../helpers/fake-rag";
import { FakeSlack, MemorySlackStore, questionEvent } from "../helpers/fake-slack";

/** 外部 AI API（Embedding・Claude）の呼び出し回数を数える依存関係 */
function setup(limit = { perMinute: 5, perDay: 100 }) {
  const store = new MemoryRagStore();
  store.hits = [hit(1), hit(2)];
  let t = Date.parse("2026-12-06T09:00:00Z");
  store.now = () => t;
  const claude = fakeClaude(claudeMessage([{ text: "回答です。", cite: [0] }]));
  const base = fakeEmbedder();
  const embedCalls: string[][] = [];
  const embedder: Embedder = { model: base.model, embed: async (x) => (embedCalls.push(x), base.embed(x)) };
  const deps: AskDeps = { store, embedder, claude: claude.client, answer: { model: "claude-opus-5-5", effort: "medium" }, matchCount: 5, threshold: 0.3, rateLimit: limit };
  return { store, claude, embedCalls, deps, advance: (ms: number) => (t += ms) };
}
const web = { kind: "web" as const, userId: "user-1" };

describe("利用回数の制限（1人あたり 1分5回・1日100回）", () => {
  it("1分間に5回までは回答し、6回目は rate_limited。超過時は Embedding・Claude・検索を呼ばない", async () => {
    const s = setup();
    for (let i = 0; i < 5; i++) expect((await askQuestion({ query: `質問${i}`, actor: web }, s.deps)).status).toBe("answer");
    const embedsBefore = s.embedCalls.length;
    const claudeBefore = s.claude.calls.length;
    const searchesBefore = s.store.searches.length;

    const r = await askQuestion({ query: "6回目", actor: web }, s.deps);
    expect(r).toMatchObject({ status: "rate_limited", limit: "per_minute" });
    expect(s.embedCalls.length).toBe(embedsBefore);
    expect(s.claude.calls.length).toBe(claudeBefore);
    expect(s.store.searches.length).toBe(searchesBefore);
    // 超過は監査ログに記録（DB では action = 'error'、reason = rate_limited）
    expect(s.store.logs.at(-1)).toMatchObject({ kind: "failure", data: { stage: "rate_limit", reason: "rate_limited", query: "6回目" } });
  });

  it("1分たてば再び使える。1日の上限は1分の枠をまたいでも数える", async () => {
    const s = setup({ perMinute: 2, perDay: 3 });
    expect((await askQuestion({ query: "a", actor: web }, s.deps)).status).toBe("answer");
    expect((await askQuestion({ query: "b", actor: web }, s.deps)).status).toBe("answer");
    expect((await askQuestion({ query: "c", actor: web }, s.deps)).status).toBe("rate_limited");
    s.advance(61_000);
    expect((await askQuestion({ query: "d", actor: web }, s.deps)).status).toBe("answer"); // 1日で3回目
    s.advance(61_000);
    const r = await askQuestion({ query: "e", actor: web }, s.deps);
    expect(r).toMatchObject({ status: "rate_limited", limit: "per_day" });
    if (r.status === "rate_limited") expect(r.retryAfterSeconds).toBeGreaterThan(3600);
  });

  it("利用者ごとに別枠（別の人は制限されない）", async () => {
    const s = setup({ perMinute: 1, perDay: 100 });
    expect((await askQuestion({ query: "a", actor: web }, s.deps)).status).toBe("answer");
    expect((await askQuestion({ query: "b", actor: web }, s.deps)).status).toBe("rate_limited");
    expect((await askQuestion({ query: "c", actor: { kind: "web", userId: "user-2" } }, s.deps)).status).toBe("answer");
  });

  it("判定は正規化した質問で記録し、入力エラーは数えない", async () => {
    const s = setup();
    await expect(askQuestion({ query: "   ", actor: web }, s.deps)).rejects.toThrow();
    expect(s.store.quotaCalls).toBe(0);
    await askQuestion({ query: "ＩＴの⻑期計画？", actor: web }, s.deps);
    expect(s.store.searches[0].query).toBe("ITの長期計画?");
  });

  it("判定・記録に失敗したら例外（外部 AI API は呼ばない＝制限を確認できないまま費用を発生させない）", async () => {
    const s = setup();
    s.store.failQuota = true;
    await expect(askQuestion({ query: "q", actor: web }, s.deps)).rejects.toThrow("quota check failed");
    expect(s.embedCalls).toHaveLength(0);
    expect(s.claude.calls).toHaveLength(0);
  });

  it("Web（POST /api/ask）: 429・Retry-After・回答を含めない", async () => {
    const s = setup({ perMinute: 1, perDay: 100 });
    await handleAsk({ query: "a" }, "user-1", s.deps);
    const r = await handleAsk({ query: "b" }, "user-1", s.deps);
    expect(r.status).toBe(429);
    expect(r.body).toMatchObject({ status: "rate_limited" });
    expect(r.body.message).toContain("1分あたり1回");
    expect(Number(r.headers?.["Retry-After"])).toBeGreaterThan(0);
    expect(JSON.stringify(r.body)).not.toContain("回答です");
  });

  it("Slack: DM に上限の案内、チャンネルには「回答できませんでした」。会話履歴は残さず、イベントは done", async () => {
    const s = setup({ perMinute: 1, perDay: 100 });
    const slack = new FakeSlack();
    const slackStore = new MemorySlackStore();
    const deps = { slack, store: slackStore, ask: () => s.deps };
    const ev = (id: string, ts: string) =>
      questionEvent({ eventId: id, eventType: "app_mention", channelId: "C1", channelType: "channel", messageTs: ts, threadTs: ts });
    await slackStore.claim(ev("E1", "1.0"));
    expect(await processSlackEvent(ev("E1", "1.0"), deps)).toBe("answered");
    await slackStore.claim(ev("E2", "2.0"));
    const embedsBefore = s.embedCalls.length;
    expect(await processSlackEvent(ev("E2", "2.0"), deps)).toBe("rate_limited");
    expect(s.embedCalls.length).toBe(embedsBefore);
    expect(slack.visibleIn("D-U_HR").at(-1)).toContain("利用回数の上限");
    expect(slack.visibleIn("C1").at(-1)).toBe(CHANNEL_FAILED);
    expect(slackStore.events.get("E2")?.status).toBe("done");
    expect(slackStore.history.filter((h) => h.threadTs === "2.0")).toHaveLength(0);
  });

  it("案内文と DB 応答の変換", () => {
    expect(rateLimitMessage({ perMinute: 5, perDay: 100 }, 42)).toBe("利用回数の上限（1分あたり5回・1日あたり100回）に達しました。約42秒後に再度お試しください。");
    expect(rateLimitMessage({ perMinute: 5, perDay: 100 }, 90)).toContain("約2分後");
    expect(rateLimitMessage({ perMinute: 5, perDay: 100 }, 7200)).toContain("約2時間後");
    expect(quotaFromJson({ allowed: true, remaining_minute: 3 })).toEqual({ allowed: true });
    expect(quotaFromJson({ allowed: false, limit: "per_day", retry_after_seconds: 100, log_id: 9 })).toEqual({
      allowed: false,
      limit: "per_day",
      retryAfterSeconds: 100,
      logId: 9,
    });
  });
});
