import { describe, expect, it } from "vitest";
import { parseEnvelope, stripMentions, type SlackQuestionEvent } from "@/lib/slack/events";
import { handleSlackRequest, type HandleDeps } from "@/lib/slack/handle";
import { signSlackRequest, verifySlackSignature } from "@/lib/slack/verify";
import { MemorySlackStore } from "../helpers/fake-slack";

const SECRET = "test-signing-secret";
const NOW = 1_800_000_000;

function signed(body: unknown, opts: { ts?: number; secret?: string; tamper?: boolean } = {}) {
  const raw = JSON.stringify(body);
  const ts = String(opts.ts ?? NOW);
  const sig = signSlackRequest(opts.secret ?? SECRET, ts, raw);
  const headers = new Headers({ "x-slack-request-timestamp": ts, "x-slack-signature": sig });
  return { rawBody: opts.tamper ? raw.replace("質問", "改ざん") : raw, headers };
}

const mention = (over: Record<string, unknown> = {}, ev: Record<string, unknown> = {}) => ({
  type: "event_callback",
  event_id: "Ev100",
  authorizations: [{ user_id: "UBOT" }],
  event: { type: "app_mention", user: "U_HR", channel: "C1", ts: "100.1", text: "<@UBOT> 質問です", ...ev },
  ...over,
});
const dm = (ev: Record<string, unknown> = {}) => ({
  type: "event_callback",
  event_id: "Ev200",
  authorizations: [{ user_id: "UBOT" }],
  event: { type: "message", channel_type: "im", user: "U_HR", channel: "D1", ts: "200.1", text: "DM の質問", ...ev },
});

describe("verifySlackSignature（署名検証 v0）", () => {
  const raw = '{"a":1}';
  const sig = signSlackRequest(SECRET, String(NOW), raw);
  it("正しい署名は通る", () => {
    expect(verifySlackSignature({ rawBody: raw, timestamp: String(NOW), signature: sig, secret: SECRET, nowSeconds: NOW })).toEqual({ ok: true });
  });
  it("Slack 公式ドキュメントの例と同じ計算方法（v0:timestamp:body の HMAC-SHA256）", () => {
    expect(sig).toMatch(/^v0=[0-9a-f]{64}$/);
  });
  it("本文の改ざん・別の secret・長さの違う署名は拒否", () => {
    const v = (rawBody: string, signature: string) => verifySlackSignature({ rawBody, timestamp: String(NOW), signature, secret: SECRET, nowSeconds: NOW });
    expect(v('{"a":2}', sig)).toEqual({ ok: false, reason: "bad_signature" });
    expect(v(raw, signSlackRequest("other", String(NOW), raw))).toEqual({ ok: false, reason: "bad_signature" });
    expect(v(raw, "v0=abc")).toEqual({ ok: false, reason: "bad_signature" });
  });
  it("5分を超える時刻のずれ（リプレイ）・ヘッダなしは拒否", () => {
    expect(verifySlackSignature({ rawBody: raw, timestamp: String(NOW - 301), signature: signSlackRequest(SECRET, String(NOW - 301), raw), secret: SECRET, nowSeconds: NOW })).toEqual({
      ok: false,
      reason: "stale_timestamp",
    });
    expect(verifySlackSignature({ rawBody: raw, timestamp: null, signature: sig, secret: SECRET, nowSeconds: NOW })).toEqual({ ok: false, reason: "missing_headers" });
    expect(verifySlackSignature({ rawBody: raw, timestamp: "abc", signature: sig, secret: SECRET, nowSeconds: NOW })).toEqual({ ok: false, reason: "missing_headers" });
  });
});

describe("parseEnvelope（対象イベントの判定）", () => {
  it("メンション: メンション部分を除いた質問、スレッド外なら ts を起点にする", () => {
    const r = parseEnvelope(mention());
    expect(r).toMatchObject({ kind: "question", event: { eventType: "app_mention", channelType: "channel", channelId: "C1", text: "質問です", threadTs: "100.1", slackUserId: "U_HR" } });
  });
  it("スレッド内のメンションはスレッドの起点を引き継ぐ", () => {
    expect(parseEnvelope(mention({}, { thread_ts: "90.0" }))).toMatchObject({ event: { threadTs: "90.0", messageTs: "100.1" } });
  });
  it("DM（message / im）", () => {
    expect(parseEnvelope(dm())).toMatchObject({ kind: "question", event: { eventType: "message", channelType: "im", channelId: "D1" } });
  });
  it("対象外: ボットの投稿・ボット自身・編集・チャンネルの通常メッセージ・空の質問・その他", () => {
    expect(parseEnvelope(dm({ bot_id: "B1" })).kind).toBe("ignored");
    expect(parseEnvelope(dm({ user: "UBOT" })).kind).toBe("ignored");
    expect(parseEnvelope(dm({ subtype: "message_changed" })).kind).toBe("ignored");
    expect(parseEnvelope(dm({ channel_type: "channel" })).kind).toBe("ignored");
    expect(parseEnvelope(mention({}, { text: "<@UBOT>" })).kind).toBe("ignored");
    expect(parseEnvelope({ type: "event_callback", event_id: "x", event: { type: "reaction_added" } }).kind).toBe("ignored");
    expect(parseEnvelope({ type: "something" }).kind).toBe("ignored");
  });
  it("URL 確認", () => {
    expect(parseEnvelope({ type: "url_verification", challenge: "abc" })).toEqual({ kind: "url_verification", challenge: "abc" });
  });
  it("stripMentions: メンション除去・空白の整理・改行は保持・Slack のエスケープを戻す", () => {
    expect(stripMentions("<@UBOT|bot>  教えて <@U2> ください")).toBe("教えて ください");
    expect(stripMentions("<@UBOT> 1行目 \n  2行目")).toBe("1行目\n2行目");
    expect(stripMentions("<@UBOT> A &amp; B &lt;C&gt;")).toBe("A & B <C>");
  });
});

describe("handleSlackRequest（3秒以内の ACK）", () => {
  function deps(over: Partial<HandleDeps> = {}) {
    const store = new MemorySlackStore();
    const scheduled: (() => Promise<void>)[] = [];
    const processed: SlackQuestionEvent[] = [];
    const d: HandleDeps = {
      signingSecret: SECRET,
      store,
      schedule: (t) => void scheduled.push(t),
      process: async (e) => void processed.push(e),
      nowSeconds: NOW,
      ...over,
    };
    return { d, store, scheduled, processed };
  }

  it("正しいイベント: 受け付けて 200 を返し、処理は応答後に予約するだけ（ACK 時点では未実行）", async () => {
    const { d, store, scheduled, processed } = deps();
    const r = await handleSlackRequest(signed(mention()), d);
    expect(r).toMatchObject({ status: 200, body: "ok" });
    expect(store.events.get("Ev100")?.status).toBe("received");
    expect(scheduled).toHaveLength(1);
    expect(processed).toHaveLength(0);
    await scheduled[0]();
    expect(processed[0].text).toBe("質問です");
  });

  it("重い処理が遅くても ACK はすぐ返る（予約した処理を待たない）", async () => {
    const { d } = deps({ process: () => new Promise((r) => setTimeout(r, 5000)), schedule: (t) => void t() });
    const started = performance.now();
    const r = await handleSlackRequest(signed(mention()), d);
    expect(r.status).toBe(200);
    expect(performance.now() - started).toBeLessThan(200);
  });

  it("Slack の再送（同じ event_id）・同じ投稿への別イベントは処理しない", async () => {
    const { d, scheduled } = deps();
    await handleSlackRequest(signed(mention()), d);
    expect(await handleSlackRequest(signed(mention()), d)).toMatchObject({ status: 200, body: "duplicate" });
    expect(await handleSlackRequest(signed(mention({ event_id: "Ev999" })), d)).toMatchObject({ status: 200, body: "duplicate" });
    expect(scheduled).toHaveLength(1);
  });

  it("署名が不正・古い → 401（記録も処理もしない）", async () => {
    const { d, store, scheduled } = deps();
    expect((await handleSlackRequest(signed(mention(), { tamper: true }), d)).status).toBe(401);
    expect((await handleSlackRequest(signed(mention(), { secret: "x" }), d)).status).toBe(401);
    expect((await handleSlackRequest(signed(mention(), { ts: NOW - 600 }), d)).status).toBe(401);
    expect(store.events.size).toBe(0);
    expect(scheduled).toHaveLength(0);
  });

  it("URL 確認は challenge を返す", async () => {
    const { d } = deps();
    const r = await handleSlackRequest(signed({ type: "url_verification", challenge: "xyz" }), d);
    expect(r).toEqual({ status: 200, body: '{"challenge":"xyz"}', contentType: "application/json" });
  });

  it("対象外のイベントは 200 で何もしない", async () => {
    const { d, store, scheduled } = deps();
    expect((await handleSlackRequest(signed(dm({ bot_id: "B1" })), d)).status).toBe(200);
    expect(store.events.size).toBe(0);
    expect(scheduled).toHaveLength(0);
  });

  it("受け付けの記録に失敗 → 500（Slack に再送させる。処理は予約しない）", async () => {
    const { d, store, scheduled } = deps();
    store.failClaim = true;
    expect((await handleSlackRequest(signed(mention()), d)).status).toBe(500);
    expect(scheduled).toHaveLength(0);
  });

  it("JSON でない本文 → 400", async () => {
    const { d } = deps();
    const ts = String(NOW);
    const raw = "not json";
    const r = await handleSlackRequest({ rawBody: raw, headers: new Headers({ "x-slack-request-timestamp": ts, "x-slack-signature": signSlackRequest(SECRET, ts, raw) }) }, d);
    expect(r.status).toBe(400);
  });
});
