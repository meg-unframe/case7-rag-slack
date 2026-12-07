import "server-only";
import Anthropic from "@anthropic-ai/sdk";
import type { SupabaseClient } from "@supabase/supabase-js";
import { openAIEmbedder } from "@/lib/embedding";
import { env } from "@/lib/env";
import { supabaseAdmin } from "@/lib/supabase/admin";
import type { ClaudeClient } from "./answer";
import type { AskDeps } from "./ask";
import { SupabaseRagStore } from "./store";

/**
 * 本番用の依存関係（実際の OpenAI / Anthropic / Supabase）。サーバー専用。
 * userClient: Web 検索ではログインユーザーのクライアントを渡す（部署別 RLS を効かせるため）。
 */
export function productionAskDeps(userClient?: SupabaseClient): AskDeps {
  const c = env("claude");
  const rag = env("rag");
  return {
    store: new SupabaseRagStore(supabaseAdmin(), userClient),
    embedder: openAIEmbedder(),
    claude: new Anthropic({ apiKey: c.ANTHROPIC_API_KEY }) as unknown as ClaudeClient,
    answer: { model: c.CLAUDE_MODEL, effort: c.RAG_CLAUDE_EFFORT },
    matchCount: rag.RAG_MATCH_COUNT,
    threshold: rag.RAG_MATCH_THRESHOLD,
    rateLimit: { perMinute: rag.RAG_RATE_LIMIT_PER_MINUTE, perDay: rag.RAG_RATE_LIMIT_PER_DAY },
  };
}
