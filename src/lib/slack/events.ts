/**
 * Slack Events API のペイロードを、ボットが処理するイベントに変換する。
 * 対象: app_mention（チャンネルでのメンション）と message（channel_type = im の DM）のみ。
 * 対象外: ボット自身・他ボットの投稿、編集・削除などの subtype 付きメッセージ、空の質問、その他のイベント。
 */
export type SlackQuestionEvent = {
  eventId: string;
  eventType: "app_mention" | "message";
  /** 回答・進捗を投稿するチャンネル（DM なら DM のチャンネル） */
  channelId: string;
  channelType: "channel" | "im";
  /** 質問の投稿時刻（Slack のメッセージ ID） */
  messageTs: string;
  /** スレッドの起点。スレッド外の投稿ならその投稿自身 */
  threadTs: string;
  slackUserId: string;
  text: string;
};

export type ParsedEnvelope =
  | { kind: "url_verification"; challenge: string }
  | { kind: "question"; event: SlackQuestionEvent }
  | { kind: "ignored"; reason: string; eventId?: string };

type Raw = Record<string, unknown>;
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/**
 * <@U123> / <@U123|name> のメンションを取り除き、Slack のエスケープ（&amp; &lt; &gt;）を元の文字に戻す。
 * 改行は残し、行内の空白だけを詰める（複数行の質問の構造を保つ）。
 */
export function stripMentions(text: string): string {
  return text
    .replace(/<@[A-Z0-9]+(?:\|[^>]*)?>/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/[ \t\u3000]+/g, " ")
    .replace(/ *\n */g, "\n")
    .trim();
}

export function parseEnvelope(body: unknown): ParsedEnvelope {
  const b = (body ?? {}) as Raw;
  if (b.type === "url_verification" && str(b.challenge)) return { kind: "url_verification", challenge: b.challenge as string };
  if (b.type !== "event_callback") return { kind: "ignored", reason: `type=${String(b.type)}` };

  const eventId = str(b.event_id);
  const e = (b.event ?? {}) as Raw;
  if (!eventId) return { kind: "ignored", reason: "event_id なし" };

  const botUserIds = new Set(
    ((b.authorizations as Raw[] | undefined) ?? []).map((a) => str(a.user_id)).filter((x): x is string => !!x),
  );
  if (e.bot_id || e.bot_profile) return { kind: "ignored", reason: "ボットの投稿", eventId };
  if (e.subtype) return { kind: "ignored", reason: `subtype=${String(e.subtype)}`, eventId };

  const user = str(e.user);
  const channel = str(e.channel);
  const ts = str(e.ts);
  if (!user || !channel || !ts) return { kind: "ignored", reason: "user / channel / ts なし", eventId };
  if (botUserIds.has(user)) return { kind: "ignored", reason: "ボット自身の投稿", eventId };

  let eventType: SlackQuestionEvent["eventType"];
  let channelType: SlackQuestionEvent["channelType"];
  if (e.type === "app_mention") {
    eventType = "app_mention";
    channelType = "channel";
  } else if (e.type === "message" && e.channel_type === "im") {
    eventType = "message";
    channelType = "im";
  } else {
    return { kind: "ignored", reason: `event.type=${String(e.type)} channel_type=${String(e.channel_type)}`, eventId };
  }

  const text = stripMentions(typeof e.text === "string" ? e.text : "");
  if (!text) return { kind: "ignored", reason: "質問が空", eventId };

  return {
    kind: "question",
    event: { eventId, eventType, channelId: channel, channelType, messageTs: ts, threadTs: str(e.thread_ts) ?? ts, slackUserId: user, text },
  };
}
