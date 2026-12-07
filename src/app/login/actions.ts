"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
import { envReport } from "@/lib/env";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export type LoginState = { error?: string };

const signInSchema = z.object({
  email: z.email("メールアドレスの形式が正しくありません"),
  password: z.string().min(1, "パスワードを入力してください"),
});

/** 利用者の登録は管理者が行う（scripts/admin-users.mts）。ここではログインのみ */
export async function signIn(_prev: LoginState, formData: FormData): Promise<LoginState> {
  if (envReport().supabase !== "ok") return { error: "サーバーの設定が未完了です" };
  const parsed = signInSchema.safeParse({ email: formData.get("email"), password: formData.get("password") });
  if (!parsed.success) return { error: parsed.error.issues[0].message };
  const supabase = await createSupabaseServerClient();
  const { error } = await supabase.auth.signInWithPassword(parsed.data);
  // 失敗の理由（未登録 / パスワード違い）は区別して出さない
  if (error) return { error: "メールアドレスまたはパスワードが正しくありません" };
  redirect("/search");
}

export async function signOut(): Promise<void> {
  if (envReport().supabase === "ok") {
    const supabase = await createSupabaseServerClient();
    await supabase.auth.signOut();
  }
  redirect("/login");
}
