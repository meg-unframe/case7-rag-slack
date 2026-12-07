import { describe, expect, it } from "vitest";
import { fakeEmbedder, type Embedder } from "@/lib/embedding";
import { askQuestion, AskInputError, type AskDeps } from "@/lib/rag/ask";
import { handleAsk } from "@/lib/rag/http";
import { ACCESS_DENIED_MESSAGE, ERROR_MESSAGE, NO_ANSWER_MESSAGE } from "@/lib/rag/types";
import { claudeMessage, fakeClaude, hit, MemoryRagStore } from "../helpers/fake-rag";

function setup(reply = claudeMessage([{ text: "削減率は10%です。", cite: [0] }])) {
  const store = new MemoryRagStore();
  store.hits = [hit(1), hit(2), hit(3)];
  const claude = fakeClaude(reply);
  let t = 1000;
  const deps: AskDeps = {
    store,
    embedder: fakeEmbedder(),
    claude: claude.client,
    answer: { model: "claude-opus-5-5", effort: "medium" },
    matchCount: 5,
    threshold: 0.3,
    rateLimit: { perMinute: 1000, perDay: 100000 },
    now: () => (t += 50),
  };
  return { store, claude, deps };
}
const web = { kind: "web" as const, userId: "user-1" };

describe("askQuestion", () => {
  it("検索 → 出典付き回答 → 回答ログ（検索ログに紐付け、出典チャンクを記録）", async () => {
    const { store, claude, deps } = setup();
    const r = await askQuestion({ query: "コスト削減は？", actor: web }, deps);
    expect(r.status).toBe("answer");
    if (r.status !== "answer") return;
    expect(r.message).toBe("削減率は10%です。[1]");
    expect(r.sources[0]).toMatchObject({ documentTitle: "文書1", sectionTitle: "1. 見出し", pageStart: 1 });
    expect(claude.calls).toHaveLength(1);
    const [search, answer] = store.logs;
    // 質問は NFKC で正規化されて記録される（全角「？」→ 半角「?」）
    expect(search).toMatchObject({ kind: "search", data: { query: "コスト削減は?", chunkIds: ["chunk-1", "chunk-2", "chunk-3"] } });
    expect(answer).toMatchObject({ kind: "answer", data: { searchLogId: search.id, action: "answer", citedChunkIds: ["chunk-1"], answer: r.message } });
    expect((answer.data.metadata as Record<string, unknown>).model).toBe("claude-opus-5-5");
    expect(answer.data.latencyMs).toBeGreaterThan(0);
  });

  it("質問は取り込みと同じ正規化（NFKC・部首）をしてから検索・記録する", async () => {
    const { store, deps } = setup();
    await askQuestion({ query: "  ＩＴ部の⾏程と⻑期計画  ", actor: web }, deps);
    expect(store.searches[0].query).toBe("IT部の行程と長期計画");
  });

  it("部署・作成年・客先の絞り込み条件をそのまま検索に渡す", async () => {
    const { store, deps } = setup();
    await askQuestion({ query: "q", actor: web, filters: { department: "hr", createdYear: "2024年", customer: "架空社" } }, deps);
    expect(store.searches[0].filters).toEqual({ department: "hr", createdYear: "2024年", customer: "架空社" });
  });

  it("該当なし①: しきい値以上のチャンクが0件 → Claude を呼ばずに「該当なし」を記録", async () => {
    const { store, claude, deps } = setup();
    store.hits = [hit(1, { similarity: 0.1 })];
    const r = await askQuestion({ query: "宇宙開発向けの提案書は？", actor: web }, deps);
    expect(r).toMatchObject({ status: "no_answer", reason: "no_hits", message: NO_ANSWER_MESSAGE });
    expect(claude.calls).toHaveLength(0);
    expect(store.logs.at(-1)).toMatchObject({ kind: "answer", data: { action: "no_answer", citedChunkIds: [] } });
  });

  it("該当なし②: Claude が出典なしで答えた → 「該当なし」（根拠のない回答を返さない）", async () => {
    const { store, deps } = setup(claudeMessage([{ text: "一般的には新型コロナ対策として…" }]));
    const r = await askQuestion({ query: "新型コロナ対策は？", actor: web }, deps);
    expect(r).toMatchObject({ status: "no_answer", reason: "no_citations", message: NO_ANSWER_MESSAGE });
    expect(r.message).not.toContain("新型コロナ");
    expect(store.logs.at(-1)).toMatchObject({ data: { action: "no_answer", answer: NO_ANSWER_MESSAGE } });
  });

  it("部署未登録 → access_denied（Claude・回答ログなし）", async () => {
    const { store, claude, deps } = setup();
    store.registered = false;
    const r = await askQuestion({ query: "q", actor: web }, deps);
    expect(r).toMatchObject({ status: "access_denied", message: ACCESS_DENIED_MESSAGE });
    expect(claude.calls).toHaveLength(0);
    expect(store.logs.map((l) => l.kind)).toEqual(["access_denied"]);
  });

  it("検索ログを保存できない → 例外（検索結果も回答も返さない）", async () => {
    const { store, claude, deps } = setup();
    store.failSearchLog = true;
    await expect(askQuestion({ query: "q", actor: web }, deps)).rejects.toThrow("audit write failed");
    expect(claude.calls).toHaveLength(0);
  });

  it("回答ログを保存できない → 例外（Claude の回答を返さない）", async () => {
    const { store, claude, deps } = setup();
    store.failAnswerLog = true;
    await expect(askQuestion({ query: "q", actor: web }, deps)).rejects.toThrow("answer log failed");
    expect(claude.calls).toHaveLength(1); // 回答は生成されたが、記録できないので返さない
  });

  it("Embedding の失敗は error として記録し、検索しない", async () => {
    const { store, deps } = setup();
    const failing: Embedder = { model: "x", embed: async () => Promise.reject(new Error("HTTP 500")) };
    const r = await askQuestion({ query: "q", actor: web }, { ...deps, embedder: failing });
    expect(r).toMatchObject({ status: "error", message: ERROR_MESSAGE });
    expect(store.searches).toHaveLength(0);
    expect(store.logs).toMatchObject([{ kind: "failure", data: { stage: "embedding", message: "HTTP 500" } }]);
  });

  it("Claude API の失敗・拒否は error として回答ログに記録", async () => {
    const { store, deps } = setup();
    const boom = fakeClaude(() => Promise.reject(Object.assign(new Error("overloaded"), { status: 529 })));
    const r1 = await askQuestion({ query: "q", actor: web }, { ...deps, claude: boom.client });
    expect(r1).toMatchObject({ status: "error", message: ERROR_MESSAGE });
    expect(store.logs.at(-1)).toMatchObject({ data: { action: "error", metadata: expect.objectContaining({ stage: "claude", status: 529 }) } });

    const refused = fakeClaude(claudeMessage([{ text: "" }], { stop_reason: "refusal" }));
    const r2 = await askQuestion({ query: "q", actor: web }, { ...deps, claude: refused.client });
    expect(r2.status).toBe("error");
    expect(store.logs.at(-1)).toMatchObject({ data: { action: "error", metadata: expect.objectContaining({ reason: "refusal" }) } });
  });

  it("空・長すぎる質問は入力エラー（検索・記録しない）", async () => {
    const { store, deps } = setup();
    await expect(askQuestion({ query: "   ", actor: web }, deps)).rejects.toBeInstanceOf(AskInputError);
    await expect(askQuestion({ query: "あ".repeat(1001), actor: web }, deps)).rejects.toBeInstanceOf(AskInputError);
    expect(store.logs).toHaveLength(0);
  });

  it("Slack の利用者もそのまま記録される（部署は DB が決める）", async () => {
    const { store, deps } = setup();
    await askQuestion({ query: "q", actor: { kind: "slack", slackUserId: "U0123ABCD" } }, deps);
    expect(store.logs[0].actor).toEqual({ kind: "slack", slackUserId: "U0123ABCD" });
  });
});

describe("handleAsk（POST /api/ask）", () => {
  it("回答: 200、出典ラベル（文書名 / 見出し / ページ）と検索結果", async () => {
    const { deps } = setup();
    const r = await handleAsk({ query: "q", filters: { department: "", createdYear: "", customer: "" } }, "user-1", deps);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: "answer", sources: [{ n: 1, label: "文書1 / 1. 見出し / p.1" }] });
    expect("results" in r.body && r.body.results).toHaveLength(3);
  });

  it("空文字の絞り込みは条件なし、不正な部署コードは 400", async () => {
    const { store, deps } = setup();
    await handleAsk({ query: "q", filters: { department: "", createdYear: " ", customer: "" } }, "user-1", deps);
    expect(store.searches[0].filters).toEqual({});
    expect((await handleAsk({ query: "q", filters: { department: "secret" } }, "user-1", deps)).status).toBe(400);
    expect((await handleAsk({ nope: 1 }, "user-1", deps)).status).toBe(400);
    expect((await handleAsk({ query: "" }, "user-1", deps)).status).toBe(400);
  });

  it("監査ログの保存失敗: 500 で回答を含めない", async () => {
    const { store, deps } = setup();
    store.failAnswerLog = true;
    const errors: unknown[] = [];
    const r = await handleAsk({ query: "q" }, "user-1", deps, (e) => errors.push(e));
    expect(r.status).toBe(500);
    expect(JSON.stringify(r.body)).not.toContain("削減率");
    expect(errors).toHaveLength(1);
  });

  it("部署未登録: 403、Claude の失敗: 502、該当なし: 200", async () => {
    const a = setup();
    a.store.registered = false;
    expect((await handleAsk({ query: "q" }, "u", a.deps)).status).toBe(403);
    const b = setup(claudeMessage([{ text: "" }], { stop_reason: "refusal" }));
    expect((await handleAsk({ query: "q" }, "u", b.deps)).status).toBe(502);
    const c = setup(claudeMessage([{ text: "該当なし" }]));
    expect(await handleAsk({ query: "q" }, "u", c.deps)).toMatchObject({ status: 200, body: { status: "no_answer", message: NO_ANSWER_MESSAGE } });
  });
});
