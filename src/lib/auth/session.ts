import "server-only";
import type { SupabaseClient, User } from "@supabase/supabase-js";
import { connection } from "next/server";
import { envReport } from "@/lib/env";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export type AuthResult =
  | { ok: true; user: User; supabase: SupabaseClient }
  | { ok: false; status: 401 | 503; reason: string };

/**
 * ページ・API の認可チェック（本判定。proxy.ts は画面遷移用の楽観チェック）。
 * getUser() は Supabase Auth に問い合わせてトークンを検証する。部署の判定は DB（RLS / search_and_log）が行う。
 */
export async function authorizeRequest(): Promise<AuthResult> {
  await connection();
  if (envReport().supabase !== "ok") return { ok: false, status: 503, reason: "サーバーの設定が未完了です" };
  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase.auth.getUser();
  if (error || !data.user) return { ok: false, status: 401, reason: "ログインが必要です" };
  return { ok: true, user: data.user, supabase };
}
