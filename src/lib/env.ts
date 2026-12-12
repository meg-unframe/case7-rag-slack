import { z } from "zod";

/**
 * 環境変数は機能グループごとに遅延検証する。
 * （フェーズ途中で Slack / SharePoint の値が未設定でも、他の機能は動かせるようにするため）
 */
const nonEmpty = z.string().trim().min(1);

const schemas = {
  supabase: z.object({
    NEXT_PUBLIC_SUPABASE_URL: z.url(),
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: nonEmpty,
    SUPABASE_SECRET_KEY: nonEmpty,
  }),
  embedding: z.object({
    OPENAI_API_KEY: nonEmpty,
    EMBEDDING_MODEL: nonEmpty.default("text-embedding-3-small"),
  }),
  claude: z.object({
    ANTHROPIC_API_KEY: nonEmpty,
    CLAUDE_MODEL: nonEmpty.default("claude-opus-5-5"),
    // CLAUDE_EFFORT は Claude Code 自体が使う名前のため RAG_ を付ける
    RAG_CLAUDE_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("medium"),
  }),
  slack: z.object({
    SLACK_BOT_TOKEN: nonEmpty.startsWith("xoxb-"),
    SLACK_SIGNING_SECRET: nonEmpty,
  }),
  sharepoint: z.object({
    MS_TENANT_ID: nonEmpty,
    MS_CLIENT_ID: nonEmpty,
    MS_CLIENT_SECRET: nonEmpty,
    SHAREPOINT_SITE_ID: nonEmpty,
    SHAREPOINT_DRIVE_ID: nonEmpty,
    // 取り込むフォルダ（ドライブのルートからのパス。例: "/取り込み"）。省略時はドライブ全体
    SHAREPOINT_FOLDER_PATH: z.string().trim().optional(),
  }),
  cron: z.object({
    CRON_SECRET: z.string().min(16, "CRON_SECRET は16文字以上"),
  }),
  rag: z.object({
    RAG_MATCH_COUNT: z.coerce.number().int().min(1).max(50).default(5),
    RAG_MATCH_THRESHOLD: z.coerce.number().min(-1).max(1).default(0.3),
    // 利用回数の制限（1人あたり。Web と Slack を合算）
    RAG_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).max(100_000).default(5),
    RAG_RATE_LIMIT_PER_DAY: z.coerce.number().int().min(1).max(1_000_000).default(100),
  }),
} as const;

export type EnvGroup = keyof typeof schemas;
type EnvOf<G extends EnvGroup> = z.infer<(typeof schemas)[G]>;

const cache = new Map<EnvGroup, unknown>();

export function env<G extends EnvGroup>(group: G): EnvOf<G> {
  if (cache.has(group)) return cache.get(group) as EnvOf<G>;
  const parsed = schemas[group].safeParse(process.env);
  if (!parsed.success) {
    const keys = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new Error(`環境変数[${group}]が不正です\n  - ${keys.join("\n  - ")}`);
  }
  cache.set(group, parsed.data);
  return parsed.data as EnvOf<G>;
}

/** 設定状況の一覧（値は返さない） */
export function envReport(): Record<EnvGroup, string[] | "ok"> {
  const out = {} as Record<EnvGroup, string[] | "ok">;
  for (const g of Object.keys(schemas) as EnvGroup[]) {
    const r = schemas[g].safeParse(process.env);
    out[g] = r.success ? "ok" : r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
  }
  return out;
}

export const EMBEDDING_DIMENSIONS = 1536;
