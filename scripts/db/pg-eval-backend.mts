// ローカル検証用の EvalBackend（Docker の Postgres）。
//  - 全文書モード: service_role で match_chunks（RLS を通らない。読み取りのみ・監査ログなし）
//  - 閲覧可能な文書: authenticated + request.jwt.claim.sub で documents を読む（部署別 RLS）
import pg from "pg";
import type { EvalBackend, SearchAllHit } from "../../src/lib/eval/run";

export class PgEvalBackend implements EvalBackend {
  private constructor(private readonly pool: pg.Pool) {}

  static async connect(url: string) {
    const pool = new pg.Pool({ connectionString: url, max: 2 });
    await pool.query("select 1");
    return new PgEvalBackend(pool);
  }
  close() {
    return this.pool.end();
  }

  private async tx<T>(role: string, sub: string | null, sql: string, params: unknown[]): Promise<T[]> {
    const c = await this.pool.connect();
    try {
      await c.query("begin read only");
      await c.query(`set local role ${role}`);
      await c.query("select set_config('request.jwt.claim.sub', $1, true)", [sub ?? ""]);
      const r = await c.query(sql, params);
      await c.query("rollback");
      return r.rows as T[];
    } catch (e) {
      await c.query("rollback").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  searchAllDocuments(embedding: number[], k: number) {
    return this.tx<SearchAllHit>(
      "service_role",
      null,
      "select chunk_id, source_key, department_code, content, similarity, document_title, section_title from public.match_chunks($1::extensions.vector, $2, -1)",
      [JSON.stringify(embedding), k],
    );
  }

  documents() {
    return this.tx<{ source_key: string; title: string; department_code: string; chunk_count: number }>(
      "service_role",
      null,
      "select source_key, title, department_code, chunk_count from public.documents",
      [],
    );
  }

  async departmentContents() {
    const rows = await this.tx<{ department_code: string; content: string }>(
      "service_role",
      null,
      "select department_code, string_agg(content, E'\\n' order by document_id, chunk_index) as content from public.chunks group by department_code",
      [],
    );
    return new Map(rows.map((r) => [r.department_code, r.content]));
  }

  visibleDocuments(userId: string) {
    return this.tx<{ source_key: string; department_code: string }>("authenticated", userId, "select source_key, department_code from public.documents", []);
  }
}
