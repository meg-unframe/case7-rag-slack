import { afterEach, describe, expect, it } from "vitest";
import { AI_REQUIRED_GROUPS, ASK_REQUIRED_GROUPS, missingConfig, NOT_CONFIGURED_MESSAGE } from "@/lib/config";
import type { AskDeps } from "@/lib/rag/ask";
import { askPreflight } from "@/lib/rag/http";
import { CHANNEL_FAILED } from "@/lib/slack/format";
import { processSlackEvent } from "@/lib/slack/process";
import { FakeSlack, MemorySlackStore, questionEvent } from "./helpers/fake-slack";

const KEYS = ["NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "SUPABASE_SECRET_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

function setEnv(values: Partial<Record<(typeof KEYS)[number], string | undefined>>) {
  for (const k of KEYS) {
    const v = values[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}
const ALL = {
  NEXT_PUBLIC_SUPABASE_URL: "http://localhost:54321",
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "test-publishable",
  SUPABASE_SECRET_KEY: "test-secret-value",
  OPENAI_API_KEY: "test-openai-value",
  ANTHROPIC_API_KEY: "test-anthropic-value",
};

describe("設定の確認（値は返さない）", () => {
  it("すべて揃っていれば不足なし", () => {
    setEnv(ALL);
    expect(missingConfig(ASK_REQUIRED_GROUPS)).toEqual([]);
  });

  it("外部 AI API のキーが無ければ embedding / claude を不足として返す（値ではなくグループ名だけ）", () => {
    setEnv({ ...ALL, OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined });
    const missing = missingConfig(ASK_REQUIRED_GROUPS);
    expect(missing).toEqual(["embedding", "claude"]);
    expect(JSON.stringify(missing)).not.toContain("test-");
    expect(missingConfig(AI_REQUIRED_GROUPS)).toEqual(["embedding", "claude"]);
  });

  it("Supabase の設定が無ければ supabase を不足として返す", () => {
    setEnv({ ...ALL, SUPABASE_SECRET_KEY: undefined });
    expect(missingConfig(ASK_REQUIRED_GROUPS)).toEqual(["supabase"]);
  });
});

describe("POST /api/ask の事前確認（askPreflight）", () => {
  it("不足があれば 503・not_configured。不足している設定の名前は利用者に返さず、サーバーのログにだけ渡す", () => {
    const logged: string[][] = [];
    const r = askPreflight(["embedding", "claude"], (g) => logged.push(g));
    expect(r).toEqual({ status: 503, body: { status: "not_configured", message: NOT_CONFIGURED_MESSAGE } });
    expect(JSON.stringify(r)).not.toMatch(/embedding|claude|OPENAI|ANTHROPIC/);
    expect(logged).toEqual([["embedding", "claude"]]);
  });

  it("不足がなければ null（通常どおり処理する）", () => {
    expect(askPreflight([])).toBeNull();
  });
});

describe("Slack: 外部 AI API の設定が無いとき", () => {
  it("AI も利用回数の消費も呼ばずに DM で「設定未完了」を案内し、チャンネルには「回答できませんでした」", async () => {
    const slack = new FakeSlack();
    const store = new MemorySlackStore();
    let askBuilt = 0;
    const deps = {
      slack,
      store,
      ask: (): AskDeps => {
        askBuilt++;
        throw new Error("AI の依存関係を作ってはいけない");
      },
      aiConfigured: () => false,
    };
    const e = questionEvent({ eventId: "EvNC", eventType: "app_mention", channelId: "C1", channelType: "channel", messageTs: "1.0", threadTs: "1.0" });
    await store.claim(e);
    expect(await processSlackEvent(e, deps)).toBe("not_configured");
    expect(askBuilt).toBe(0); // AI の依存関係を作らない = Embedding・Claude・利用回数の消費はいずれも呼ばれない
    expect(slack.visibleIn("D-U_HR").at(-1)).toContain(NOT_CONFIGURED_MESSAGE);
    expect(slack.visibleIn("C1").at(-1)).toBe(CHANNEL_FAILED);
    expect(store.events.get("EvNC")).toMatchObject({ status: "error", error: "処理結果: not_configured" });
    expect(store.history).toHaveLength(0);
  });

  it("DM で聞かれた場合は進捗メッセージを「設定未完了」に書き換える", async () => {
    const slack = new FakeSlack();
    const store = new MemorySlackStore();
    const e = questionEvent({ eventId: "EvNC2" });
    await store.claim(e);
    await processSlackEvent(e, { slack, store, ask: () => ({}) as AskDeps, aiConfigured: () => false });
    expect(slack.visibleIn("D-U_HR")).toEqual([NOT_CONFIGURED_MESSAGE]);
  });
});
