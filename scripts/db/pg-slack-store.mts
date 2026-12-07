// ローカル検証用: Docker の素の Postgres で、本番と同じ 0005 の関数・表を service_role として使う SlackStore。
import pg from "pg";
import type { ConversationTurn } from "../../src/lib/rag/types";
import type { SlackQuestionEvent } from "../../src/lib/slack/events";
import type { SlackStore, StaleEvent } from "../../src/lib/slack/store";

export class PgSlackStore implements SlackStore {
  private constructor(private readonly pool: pg.Pool) {}

  static async connect(url: string) {
    const pool = new pg.Pool({ connectionString: url, max: 3, options: "-c role=service_role" });
    const { rows } = await pool.query("select current_user as r");
    if (rows[0].r !== "service_role") throw new Error("service_role で接続できていません");
    return new PgSlackStore(pool);
  }
  close() {
    return this.pool.end();
  }

  async claim(e: SlackQuestionEvent) {
    const { rows } = await this.pool.query("select public.claim_slack_event($1,$2,$3,$4,$5,$6,$7) as r", [e.eventId, e.eventType, e.channelId, e.channelType, e.messageTs, e.threadTs, e.slackUserId]);
    return rows[0].r as "claimed" | "duplicate";
  }
  private set(id: string, sql: string, params: unknown[] = []) {
    return this.pool.query(`update public.slack_events set ${sql}, updated_at = now() where event_id = $1`, [id, ...params]).then(() => {});
  }
  markProcessing(id: string) {
    return this.set(id, "status = 'processing'");
  }
  markDone(id: string) {
    return this.set(id, "status = 'done', finished_at = now(), error = null");
  }
  markError(id: string, message: string) {
    return this.set(id, "status = 'error', finished_at = now(), error = $2", [message]);
  }
  markNotified(id: string) {
    return this.set(id, "notified_at = now()");
  }
  async sweepStale(olderThanSeconds: number): Promise<StaleEvent[]> {
    const { rows } = await this.pool.query("select * from public.sweep_stale_slack_events($1)", [olderThanSeconds]);
    return rows.map((r) => ({ eventId: r.event_id, channelId: r.channel_id, channelType: r.channel_type, threadTs: r.thread_ts, messageTs: r.message_ts, slackUserId: r.slack_user_id }));
  }
  async loadHistory(channelId: string, threadTs: string, slackUserId: string, maxTurns: number): Promise<ConversationTurn[]> {
    const { rows } = await this.pool.query(
      "select role, content from public.slack_thread_messages where channel_id = $1 and thread_ts = $2 and slack_user_id = $3 order by id desc limit $4",
      [channelId, threadTs, slackUserId, maxTurns * 2],
    );
    return rows.reverse();
  }
  async appendTurns(channelId: string, threadTs: string, slackUserId: string, turns: (ConversationTurn & { auditLogId?: number })[]) {
    for (const t of turns) {
      await this.pool.query("insert into public.slack_thread_messages (channel_id, thread_ts, slack_user_id, role, content, audit_log_id) values ($1,$2,$3,$4,$5,$6)", [
        channelId,
        threadTs,
        slackUserId,
        t.role,
        t.content,
        t.auditLogId ?? null,
      ]);
    }
  }
  async purgeHistory(retentionDays: number) {
    const r = await this.pool.query("delete from public.slack_thread_messages where created_at < now() - make_interval(days => $1)", [retentionDays]);
    return r.rowCount ?? 0;
  }
}
