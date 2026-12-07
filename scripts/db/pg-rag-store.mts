// ローカル検証用: Docker の素の Postgres で、本番と同じ 0004 の RPC を本番と同じロールで呼ぶ RagStore。
//  - Web の検索: authenticated ロール + request.jwt.claim.sub（= auth.uid()）で search_and_log → 部署別 RLS が効く
//  - Slack の検索・回答ログ・失敗記録: service_role
import pg from "pg";
import type { AnswerLog, RagStore, SearchParams } from "../../src/lib/rag/store";
import { quotaFromJson } from "../../src/lib/rag/store";
import type { Actor, QuotaResult, RateLimit, SearchAndLogResult } from "../../src/lib/rag/types";

export class PgRagStore implements RagStore {
  private constructor(private readonly pool: pg.Pool) {}

  static async connect(url: string) {
    // 同時リクエストの検証のため複数接続を使う（利用回数の判定は DB 側で利用者ごとに直列化される）
    const pool = new pg.Pool({ connectionString: url, max: 12 });
    await pool.query("select 1");
    return new PgRagStore(pool);
  }

  close() {
    return this.pool.end();
  }

  /** 1トランザクションの中でロールを切り替えて実行する */
  private async asRole<T>(role: "authenticated" | "service_role", sub: string | null, run: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query("begin");
      await c.query(`set local role ${role}`);
      await c.query("select set_config('request.jwt.claim.sub', $1, true)", [sub ?? ""]);
      const r = await run(c);
      await c.query("commit");
      return r;
    } catch (e) {
      await c.query("rollback").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  async consumeQuota(actor: Actor, query: string, limit: RateLimit): Promise<QuotaResult> {
    const j = await this.asRole("service_role", null, async (c) =>
      (
        await c.query("select public.consume_query_quota($1, $2, $3, $4, $5, $6) as j", [
          actor.kind,
          actor.kind === "web" ? actor.userId : null,
          actor.kind === "slack" ? actor.slackUserId : null,
          limit.perMinute,
          limit.perDay,
          query,
        ])
      ).rows[0].j,
    );
    return quotaFromJson(j);
  }

  async searchAndLog(actor: Actor, p: SearchParams): Promise<SearchAndLogResult> {
    const args = [p.query, JSON.stringify(p.embedding), p.matchCount, p.threshold, p.filters.department ?? null, p.filters.createdYear ?? null, p.filters.customer ?? null];
    const j =
      actor.kind === "web"
        ? await this.asRole("authenticated", actor.userId, async (c) =>
            (await c.query("select public.search_and_log($1, $2::extensions.vector, $3, $4, $5, $6, $7) as j", args)).rows[0].j,
          )
        : await this.asRole("service_role", null, async (c) =>
            (
              await c.query("select public.search_and_log_for_slack_user($8, $1, $2::extensions.vector, $3, $4, $5, $6, $7, $9::jsonb) as j", [
                ...args,
                actor.slackUserId,
                p.extraMetadata ? JSON.stringify(p.extraMetadata) : null,
              ])
            ).rows[0].j,
          );
    return { status: j.status, logId: Number(j.log_id), results: j.results };
  }

  async logAnswer(log: AnswerLog): Promise<number> {
    return this.asRole("service_role", null, async (c) =>
      Number(
        (
          await c.query("select public.log_answer($1, $2, $3, $4::uuid[], $5, $6::jsonb) as id", [
            log.searchLogId,
            log.action,
            log.answer,
            log.citedChunkIds,
            log.latencyMs,
            JSON.stringify(log.metadata),
          ])
        ).rows[0].id,
      ),
    );
  }

  async logFailure(actor: Actor, query: string, stage: string, message: string): Promise<void> {
    await this.asRole("service_role", null, (c) =>
      c.query("insert into public.audit_logs (channel, action, user_id, slack_user_id, query, metadata) values ($1, 'error', $2, $3, $4, $5)", [
        actor.kind,
        actor.kind === "web" ? actor.userId : null,
        actor.kind === "slack" ? actor.slackUserId : null,
        query,
        JSON.stringify({ stage, message }),
      ]),
    );
  }

  /** 検証用: 監査ログを読む（postgres ロール） */
  async auditRows(where = "true") {
    return (await this.pool.query(`select id, channel, action, user_id, slack_user_id, department_code, query, answer, chunk_ids::text[] as chunk_ids, metadata from public.audit_logs where ${where} order by id`)).rows;
  }

  async exec(sql: string) {
    await this.pool.query(sql);
  }
}
