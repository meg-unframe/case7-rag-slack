import type { ConversationTurn } from "@/lib/rag/types";
import type { SlackClient } from "@/lib/slack/client";
import type { SlackQuestionEvent } from "@/lib/slack/events";
import type { SlackStore, StaleEvent } from "@/lib/slack/store";

/** 疑似 Slack（API は呼ばない）。投稿・更新・DM の開始を記録する */
export class FakeSlack implements SlackClient {
  posts: { channel: string; text: string; threadTs?: string; ts: string }[] = [];
  updates: { channel: string; ts: string; text: string }[] = [];
  opened: string[] = [];
  failPost = false;
  failOpenDm = false;
  private n = 0;

  async postMessage(p: { channel: string; text: string; threadTs?: string }) {
    if (this.failPost) throw new Error("slack down");
    const ts = `9${String(++this.n).padStart(3, "0")}.000`;
    this.posts.push({ ...p, ts });
    return { channel: p.channel, ts };
  }
  async updateMessage(p: { channel: string; ts: string; text: string }) {
    this.updates.push(p);
  }
  async openDm(userId: string) {
    if (this.failOpenDm) throw new Error("cannot open dm");
    this.opened.push(userId);
    return `D-${userId}`;
  }
  /** 指定チャンネルに表示されている最終的な本文（更新を反映） */
  visibleIn(channel: string): string[] {
    return this.posts.filter((p) => p.channel === channel).map((p) => this.updates.filter((u) => u.ts === p.ts).at(-1)?.text ?? p.text);
  }
}

type Ev = { eventId: string; status: string; updatedAt: number; channelId: string; channelType: string; messageTs: string; threadTs: string; slackUserId: string; notified?: boolean; error?: string };

/** メモリ上の SlackStore（0005 と同じ規則: event_id / channel + ts で重複、本文は保存しない） */
export class MemorySlackStore implements SlackStore {
  events = new Map<string, Ev>();
  history: { channelId: string; threadTs: string; slackUserId: string; role: "user" | "assistant"; content: string; auditLogId?: number; createdAt: number }[] = [];
  failClaim = false;

  async claim(e: SlackQuestionEvent) {
    if (this.failClaim) throw new Error("db down");
    const dup = this.events.has(e.eventId) || [...this.events.values()].some((x) => x.channelId === e.channelId && x.messageTs === e.messageTs);
    if (dup) return "duplicate" as const;
    this.events.set(e.eventId, { eventId: e.eventId, status: "received", updatedAt: Date.now(), channelId: e.channelId, channelType: e.channelType, messageTs: e.messageTs, threadTs: e.threadTs, slackUserId: e.slackUserId });
    return "claimed" as const;
  }
  private set(id: string, patch: Partial<Ev>) {
    const e = this.events.get(id);
    if (e) Object.assign(e, patch, { updatedAt: Date.now() });
  }
  async markProcessing(id: string) {
    this.set(id, { status: "processing" });
  }
  async markDone(id: string) {
    this.set(id, { status: "done" });
  }
  async markError(id: string, message: string) {
    this.set(id, { status: "error", error: message });
  }
  async markNotified(id: string) {
    this.set(id, { notified: true });
  }
  async sweepStale(olderThanSeconds: number): Promise<StaleEvent[]> {
    const out: StaleEvent[] = [];
    for (const e of this.events.values()) {
      if ((e.status === "received" || e.status === "processing") && e.updatedAt < Date.now() - olderThanSeconds * 1000) {
        e.status = "error";
        e.error = "中断";
        out.push({ eventId: e.eventId, channelId: e.channelId, channelType: e.channelType, threadTs: e.threadTs, messageTs: e.messageTs, slackUserId: e.slackUserId });
      }
    }
    return out;
  }
  async loadHistory(channelId: string, threadTs: string, slackUserId: string, maxTurns: number): Promise<ConversationTurn[]> {
    return this.history
      .filter((h) => h.channelId === channelId && h.threadTs === threadTs && h.slackUserId === slackUserId)
      .slice(-maxTurns * 2)
      .map(({ role, content }) => ({ role, content }));
  }
  async appendTurns(channelId: string, threadTs: string, slackUserId: string, turns: (ConversationTurn & { auditLogId?: number })[]) {
    for (const t of turns) this.history.push({ channelId, threadTs, slackUserId, ...t, createdAt: Date.now() });
  }
  async purgeHistory(retentionDays: number) {
    const before = this.history.length;
    this.history = this.history.filter((h) => h.createdAt >= Date.now() - retentionDays * 86_400_000);
    return before - this.history.length;
  }
}

export function questionEvent(over: Partial<SlackQuestionEvent> = {}): SlackQuestionEvent {
  return {
    eventId: "Ev001",
    eventType: "message",
    channelId: "D-U_HR",
    channelType: "im",
    messageTs: "100.000",
    threadTs: "100.000",
    slackUserId: "U_HR",
    text: "クラウド移行のコストは？",
    ...over,
  };
}
