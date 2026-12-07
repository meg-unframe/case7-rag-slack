import { describe, expect, it } from "vitest";
import { fakeEmbedder, type Embedder } from "@/lib/embedding";
import type { AskDeps } from "@/lib/rag/ask";
import { NO_ANSWER_MESSAGE } from "@/lib/rag/types";
import { SlackApiError, SlackWebClient } from "@/lib/slack/client";
import { CHANNEL_DONE, CHANNEL_FAILED, escapeMrkdwn, INTERRUPTED_MESSAGE, PROGRESS_CHANNEL, PROGRESS_DM } from "@/lib/slack/format";
import { processSlackEvent, type ProcessDeps } from "@/lib/slack/process";
import { claudeMessage, fakeClaude, hit, MemoryRagStore } from "../helpers/fake-rag";
import { FakeSlack, MemorySlackStore, questionEvent } from "../helpers/fake-slack";

function setup(reply = claudeMessage([{ text: "運用コストは35%削減されました。", cite: [0] }])) {
  const slack = new FakeSlack();
  const store = new MemorySlackStore();
  const rag = new MemoryRagStore();
  rag.hits = [hit(1, { document_title: "架空システム報告書", section_title: "3. 成果" }), hit(2)];
  const claude = fakeClaude(reply);
  const embedded: string[] = [];
  const base = fakeEmbedder();
  const embedder: Embedder = { model: base.model, embed: async (t) => (embedded.push(...t), base.embed(t)) };
  const askDeps: AskDeps = { store: rag, embedder, claude: claude.client, answer: { model: "claude-opus-5-5", effort: "medium" }, matchCount: 5, threshold: 0.3, rateLimit: { perMinute: 1000, perDay: 100000 } };
  const logs: string[] = [];
  const deps: ProcessDeps = { slack, store, ask: () => askDeps, log: (m) => logs.push(m) };
  return { slack, store, rag, claude, embedded, deps, logs };
}

async function claimAndProcess(s: ReturnType<typeof setup>, e = questionEvent()) {
  await s.store.claim(e);
  return processSlackEvent(e, s.deps);
}

describe("DM での質問", () => {
  it("進捗を投稿 → 出典付きの回答に書き換え、検索ログ・回答ログ・会話履歴を保存し done", async () => {
    const s = setup();
    const outcome = await claimAndProcess(s);
    expect(outcome).toBe("answered");
    expect(s.slack.posts[0]).toMatchObject({ channel: "D-U_HR", text: PROGRESS_DM, threadTs: "100.000" });
    const final = s.slack.visibleIn("D-U_HR")[0];
    expect(final).toContain("運用コストは35%削減されました。[1]");
    expect(final).toContain("*出典*\n[1] 架空システム報告書 / 3. 見出し".replace("3. 見出し", "3. 成果") + " / p.1");
    expect(s.store.events.get("Ev001")?.status).toBe("done");
    expect(s.rag.logs.map((l) => l.kind)).toEqual(["search", "answer"]);
    expect(s.rag.searches[0].extraMetadata).toMatchObject({ event_id: "Ev001", slack_channel_type: "im", slack_thread_ts: "100.000" });
    expect(s.store.history.map((h) => [h.role, h.content])).toEqual([
      ["user", "クラウド移行のコストは？"],
      ["assistant", "運用コストは35%削減されました。[1]"],
    ]);
  });

  it("該当なしは「該当なし」を返し、会話履歴にも残す", async () => {
    const s = setup(claudeMessage([{ text: "該当なし" }]));
    expect(await claimAndProcess(s)).toBe("no_answer");
    expect(s.slack.visibleIn("D-U_HR")[0]).toBe(escapeMrkdwn(NO_ANSWER_MESSAGE));
    expect(s.store.history.at(-1)?.content).toBe(NO_ANSWER_MESSAGE);
  });

  it("部署未登録は登録依頼を返し、会話履歴は残さない", async () => {
    const s = setup();
    s.rag.registered = false;
    expect(await claimAndProcess(s)).toBe("access_denied");
    expect(s.slack.visibleIn("D-U_HR")[0]).toContain("部署が登録されていない");
    expect(s.store.history).toHaveLength(0);
  });

  it("回答ログを保存できなければ回答を送らない（エラー表示・error）", async () => {
    const s = setup();
    s.rag.failAnswerLog = true;
    expect(await claimAndProcess(s)).toBe("fatal");
    const final = s.slack.visibleIn("D-U_HR")[0];
    expect(final).not.toContain("35%");
    expect(final).toContain("回答を生成できませんでした");
    expect(s.store.events.get("Ev001")?.status).toBe("error");
    expect(s.store.history).toHaveLength(0);
  });

  it("検索ログを保存できなければ Claude を呼ばずエラー", async () => {
    const s = setup();
    s.rag.failSearchLog = true;
    expect(await claimAndProcess(s)).toBe("fatal");
    expect(s.claude.calls).toHaveLength(0);
  });

  it("& < > はエスケープ（文書由来の文字列がメンションやリンクにならない）", () => {
    expect(escapeMrkdwn("<!channel> & <https://x|y>")).toBe("&lt;!channel&gt; &amp; &lt;https://x|y&gt;");
  });
});

describe("チャンネルでのメンション（回答は DM のみ）", () => {
  const channelEvent = questionEvent({ eventId: "EvC", eventType: "app_mention", channelId: "C-PUBLIC", channelType: "channel", messageTs: "300.000", threadTs: "300.000" });

  it("チャンネルには進捗と「DM で送りました」だけ。回答本文・出典は DM にだけ送る", async () => {
    const s = setup();
    expect(await claimAndProcess(s, channelEvent)).toBe("answered");
    const inChannel = s.slack.visibleIn("C-PUBLIC");
    expect(inChannel).toEqual([CHANNEL_DONE]);
    expect(s.slack.posts[0]).toMatchObject({ channel: "C-PUBLIC", text: PROGRESS_CHANNEL, threadTs: "300.000" });
    expect(inChannel.join()).not.toMatch(/35%|出典|架空システム報告書/);
    expect(s.slack.opened).toEqual(["U_HR"]);
    const inDm = s.slack.visibleIn("D-U_HR")[0];
    expect(inDm).toContain("> クラウド移行のコストは？");
    expect(inDm).toContain("35%");
  });

  it("該当なし・未登録でもチャンネルには結果を出さない", async () => {
    const s = setup(claudeMessage([{ text: "該当なし" }]));
    await claimAndProcess(s, channelEvent);
    expect(s.slack.visibleIn("C-PUBLIC")).toEqual([CHANNEL_DONE]);
    expect(s.slack.visibleIn("D-U_HR")[0]).toContain("該当なし");
  });

  it("エラー時はチャンネルに「回答できませんでした」、DM にエラー", async () => {
    const s = setup();
    s.rag.failAnswerLog = true;
    await claimAndProcess(s, channelEvent);
    expect(s.slack.visibleIn("C-PUBLIC")).toEqual([CHANNEL_FAILED]);
    expect(s.slack.visibleIn("D-U_HR")[0]).toContain("回答を生成できませんでした");
  });

  it("DM を開けない場合は回答を出さずに error（チャンネルに回答を出す代替はしない）", async () => {
    const s = setup();
    s.slack.failOpenDm = true;
    await claimAndProcess(s, channelEvent);
    expect(s.slack.visibleIn("C-PUBLIC")).toEqual([CHANNEL_FAILED]);
    expect(s.store.events.get("EvC")?.status).toBe("error");
  });
});

describe("スレッド内の会話履歴（同一スレッド・同一利用者・直近3往復）", () => {
  it("追加質問は直前の質問と結合して検索し、Claude には過去のやり取りを渡す", async () => {
    const s = setup();
    await claimAndProcess(s, questionEvent({ eventId: "E1", messageTs: "100.000", threadTs: "100.000", text: "クラウド移行の成果は？" }));
    await claimAndProcess(s, questionEvent({ eventId: "E2", messageTs: "101.000", threadTs: "100.000", text: "コストは？" }));
    expect(s.embedded.at(-1)).toBe("クラウド移行の成果は?\nコストは?");
    expect(s.rag.searches.at(-1)?.query).toBe("コストは?"); // 監査ログの質問は今回の質問
    expect(s.rag.searches.at(-1)?.extraMetadata).toMatchObject({ retrieval_query: "クラウド移行の成果は?\nコストは?" });
    const req = s.claude.calls.at(-1)!;
    expect(req.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(req.messages[0].content).toBe("クラウド移行の成果は？");
  });

  it("同じスレッドでも別の利用者の履歴は使わない（他部署の内容が混ざらない）", async () => {
    const s = setup();
    await claimAndProcess(s, questionEvent({ eventId: "E1", channelId: "C1", channelType: "channel", eventType: "app_mention", slackUserId: "U_IT", messageTs: "1.0", threadTs: "1.0", text: "IT部の秘密の質問" }));
    await claimAndProcess(s, questionEvent({ eventId: "E2", channelId: "C1", channelType: "channel", eventType: "app_mention", slackUserId: "U_HR", messageTs: "2.0", threadTs: "1.0", text: "続きの質問" }));
    expect(s.embedded.at(-1)).toBe("続きの質問");
    expect(s.claude.calls.at(-1)!.messages).toHaveLength(1);
    expect(JSON.stringify(s.claude.calls.at(-1))).not.toContain("IT部の秘密");
  });

  it("別スレッドの履歴は使わない", async () => {
    const s = setup();
    await claimAndProcess(s, questionEvent({ eventId: "E1", messageTs: "1.0", threadTs: "1.0", text: "最初" }));
    await claimAndProcess(s, questionEvent({ eventId: "E2", messageTs: "2.0", threadTs: "2.0", text: "別の話" }));
    expect(s.claude.calls.at(-1)!.messages).toHaveLength(1);
  });

  it("直近3往復まで", async () => {
    const s = setup();
    for (let i = 1; i <= 5; i++) await claimAndProcess(s, questionEvent({ eventId: `E${i}`, messageTs: `${i}.0`, threadTs: "1.0", text: `質問${i}` }));
    const msgs = s.claude.calls.at(-1)!.messages;
    expect(msgs).toHaveLength(7); // 3往復（6件）+ 今回
    expect(msgs[0].content).toBe("質問2");
  });

  it("保存期間（30日）を過ぎた履歴は削除される", async () => {
    const s = setup();
    s.store.history.push({ channelId: "D-U_HR", threadTs: "1.0", slackUserId: "U_HR", role: "user", content: "古い", createdAt: Date.now() - 31 * 86_400_000 });
    await claimAndProcess(s);
    expect(s.store.history.some((h) => h.content === "古い")).toBe(false);
  });
});

describe("異常終了の処理", () => {
  it("止まったままのイベントを error にし、利用者に DM で再質問を依頼（質問の本文は書かない）", async () => {
    const s = setup();
    await s.store.claim(questionEvent({ eventId: "Old", channelId: "C9", channelType: "channel", messageTs: "5.0", threadTs: "5.0", slackUserId: "U_IT" }));
    s.store.events.get("Old")!.updatedAt = Date.now() - 20 * 60_000;
    await claimAndProcess(s);
    expect(s.store.events.get("Old")).toMatchObject({ status: "error", notified: true });
    expect(s.slack.visibleIn("D-U_IT")).toEqual([INTERRUPTED_MESSAGE]);
    expect(s.store.events.get("Ev001")?.status).toBe("done"); // 今回のイベントは通常どおり
  });

  it("Slack への投稿ができなくても例外を外に出さず、error として記録する", async () => {
    const s = setup();
    s.slack.failPost = true;
    await expect(claimAndProcess(s)).resolves.toBe("answered");
    expect(s.store.events.get("Ev001")).toMatchObject({ status: "error", error: "Slack への回答の投稿に失敗" });
  });
});

describe("SlackWebClient（疑似 fetch。Slack には接続しない）", () => {
  const recorder = () => {
    const delays: number[] = [];
    return { delays, sleep: async (ms: number) => void delays.push(ms) };
  };
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

  it("Bot トークンで chat.postMessage を呼ぶ", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const c = new SlackWebClient("xoxb-test", { fetch: async (url, init) => (calls.push({ url, init }), json(200, { ok: true, channel: "D1", ts: "1.0" })) });
    expect(await c.postMessage({ channel: "D1", text: "hi", threadTs: "0.1" })).toEqual({ channel: "D1", ts: "1.0" });
    expect(calls[0].url).toBe("https://slack.com/api/chat.postMessage");
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe("Bearer xoxb-test");
    expect(JSON.parse(String(calls[0].init.body))).toMatchObject({ channel: "D1", text: "hi", thread_ts: "0.1" });
  });

  it("429 の Retry-After（3秒）を守って再試行", async () => {
    const r = recorder();
    let n = 0;
    const c = new SlackWebClient("xoxb-test", {
      fetch: async () => (n++ === 0 ? json(429, { ok: false, error: "ratelimited" }, { "Retry-After": "3" }) : json(200, { ok: true, channel: { id: "D9" } })),
      retry: { sleep: r.sleep },
    });
    expect(await c.openDm("U1")).toBe("D9");
    expect(r.delays).toEqual([3000]);
  });

  it("ok:false（論理エラー）は再試行せず SlackApiError", async () => {
    const r = recorder();
    let n = 0;
    const c = new SlackWebClient("xoxb-test", { fetch: async () => (n++, json(200, { ok: false, error: "channel_not_found" })), retry: { sleep: r.sleep } });
    await expect(c.updateMessage({ channel: "C", ts: "1", text: "x" })).rejects.toMatchObject({ slackError: "channel_not_found" });
    await expect(c.updateMessage({ channel: "C", ts: "1", text: "x" })).rejects.toBeInstanceOf(SlackApiError);
    expect(n).toBe(2);
    expect(r.delays).toEqual([]);
  });
});
