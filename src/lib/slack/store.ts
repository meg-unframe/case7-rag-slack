import type { SupabaseClient } from "@supabase/supabase-js";
import type { ConversationTurn } from "@/lib/rag/types";
import type { SlackQuestionEvent } from "./events";

/**
 * Slack イベントの記録（本文なし）と会話履歴の保存先。
 *  - claim: 受け付け。event_id / channel + ts が既にあれば duplicate（重複処理防止）
 *  - sweepStale: received / processing のまま一定時間を過ぎたイベントを error にして通知先を返す（異常終了の検出）
 *  - 会話履歴: 同一スレッド・同一利用者のみ読み書き。保存期間を過ぎたものは purgeHistory で削除
 */
export type StaleEvent = { eventId: string; channelId: string; channelType: string; threadTs: string | null; messageTs: string; slackUserId: string };

export interface SlackStore {
  claim(e: SlackQuestionEvent): Promise<"claimed" | "duplicate">;
  markProcessing(eventId: string): Promise<void>;
  markDone(eventId: string): Promise<void>;
  markError(eventId: string, message: string): Promise<void>;
  sweepStale(olderThanSeconds: number): Promise<StaleEvent[]>;
  markNotified(eventId: string): Promise<void>;
  loadHistory(channelId: string, threadTs: string, slackUserId: string, maxTurns: number): Promise<ConversationTurn[]>;
  appendTurns(channelId: string, threadTs: string, slackUserId: string, turns: (ConversationTurn & { auditLogId?: number })[]): Promise<void>;
  purgeHistory(retentionDays: number): Promise<number>;
}

export class SupabaseSlackStore implements SlackStore {
  constructor(private readonly admin: SupabaseClient) {}

  private async check<T>(label: string, p: PromiseLike<{ data: T; error: { message: string } | null }>): Promise<T> {
    const { data, error } = await p;
    if (error) throw new Error(`${label}: ${error.message}`);
    return data;
  }

  async claim(e: SlackQuestionEvent) {
    return this.check(
      "claim_slack_event",
      this.admin.rpc("claim_slack_event", {
        p_event_id: e.eventId,
        p_event_type: e.eventType,
        p_channel_id: e.channelId,
        p_channel_type: e.channelType,
        p_message_ts: e.messageTs,
        p_thread_ts: e.threadTs,
        p_slack_user_id: e.slackUserId,
      }),
    ) as Promise<"claimed" | "duplicate">;
  }

  private async setStatus(eventId: string, patch: Record<string, unknown>) {
    await this.check("slack_events 更新", this.admin.from("slack_events").update({ ...patch, updated_at: new Date().toISOString() }).eq("event_id", eventId));
  }
  markProcessing(eventId: string) {
    return this.setStatus(eventId, { status: "processing" });
  }
  markDone(eventId: string) {
    return this.setStatus(eventId, { status: "done", finished_at: new Date().toISOString(), error: null });
  }
  markError(eventId: string, message: string) {
    return this.setStatus(eventId, { status: "error", finished_at: new Date().toISOString(), error: message.slice(0, 500) });
  }
  markNotified(eventId: string) {
    return this.setStatus(eventId, { notified_at: new Date().toISOString() });
  }

  async sweepStale(olderThanSeconds: number) {
    const rows = await this.check(
      "sweep_stale_slack_events",
      this.admin.rpc("sweep_stale_slack_events", { p_older_than_seconds: olderThanSeconds }),
    );
    return ((rows as Record<string, string>[] | null) ?? []).map((r) => ({
      eventId: r.event_id,
      channelId: r.channel_id,
      channelType: r.channel_type,
      threadTs: r.thread_ts,
      messageTs: r.message_ts,
      slackUserId: r.slack_user_id,
    }));
  }

  async loadHistory(channelId: string, threadTs: string, slackUserId: string, maxTurns: number) {
    const rows = await this.check(
      "slack_thread_messages 読み取り",
      this.admin
        .from("slack_thread_messages")
        .select("role,content")
        .eq("channel_id", channelId)
        .eq("thread_ts", threadTs)
        .eq("slack_user_id", slackUserId)
        .order("id", { ascending: false })
        .limit(maxTurns * 2),
    );
    return ((rows as ConversationTurn[] | null) ?? []).reverse();
  }

  async appendTurns(channelId: string, threadTs: string, slackUserId: string, turns: (ConversationTurn & { auditLogId?: number })[]) {
    await this.check(
      "slack_thread_messages 書き込み",
      this.admin.from("slack_thread_messages").insert(
        turns.map((t) => ({ channel_id: channelId, thread_ts: threadTs, slack_user_id: slackUserId, role: t.role, content: t.content, audit_log_id: t.auditLogId ?? null })),
      ),
    );
  }

  async purgeHistory(retentionDays: number) {
    const cutoff = new Date(Date.now() - retentionDays * 86_400_000).toISOString();
    const rows = await this.check("slack_thread_messages 削除", this.admin.from("slack_thread_messages").delete().lt("created_at", cutoff).select("id"));
    return (rows as unknown[] | null)?.length ?? 0;
  }
}
