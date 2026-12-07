import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { isDepartmentCode, type DepartmentCode } from "@/lib/departments";

/**
 * 管理者による利用者・部署の登録（サーバー専用。Secret Key のクライアントで実行）。
 * 利用者による自己登録（サインアップ）は提供しない。
 *
 *  - addWebUser   : Supabase Auth にユーザーを作成（メール確認済み・初期パスワード）し、部署を登録
 *                   部署の登録に失敗したら作成したユーザーを削除して元に戻す
 *  - addSlackUser : Slack だけで使う利用者（ログインなし）を部署付きで登録
 *  - setDepartment: 部署・権限の変更
 *  - linkSlack    : Web 利用者に Slack ユーザー ID を紐付け
 * パスワードは戻り値にもログにも含めない。
 */
export const roleSchema = z.enum(["member", "admin"]);
export type Role = z.infer<typeof roleSchema>;

const emailSchema = z.email("メールアドレスの形式が正しくありません");
const passwordSchema = z.string().min(12, "初期パスワードは12文字以上にしてください");
const slackIdSchema = z.string().regex(/^[UW][A-Z0-9]{2,}$/, "Slack ユーザー ID の形式が正しくありません（例: U0123ABCD）");

export class AdminUserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdminUserError";
  }
}

function department(code: string): DepartmentCode {
  if (!isDepartmentCode(code)) throw new AdminUserError(`部署コードが不正です: ${code}`);
  return code;
}

function parse<T>(schema: z.ZodType<T>, v: unknown): T {
  const r = schema.safeParse(v);
  if (!r.success) throw new AdminUserError(r.error.issues[0].message);
  return r.data;
}

export type ProfileSummary = {
  profileId: string;
  userId: string | null;
  email: string | null;
  slackUserId: string | null;
  departmentCode: string;
  role: Role;
};

export async function addWebUser(
  admin: SupabaseClient,
  input: { email: string; password: string; department: string; role?: Role; displayName?: string; slackUserId?: string },
): Promise<{ userId: string; profileId: string }> {
  const email = parse(emailSchema, input.email.trim().toLowerCase());
  const password = parse(passwordSchema, input.password);
  const dept = department(input.department);
  const role = parse(roleSchema, input.role ?? "member");
  const slack = input.slackUserId ? parse(slackIdSchema, input.slackUserId) : null;

  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (error || !data.user) throw new AdminUserError(`ユーザーを作成できません: ${error?.message ?? "不明なエラー"}`);
  const userId = data.user.id;

  const { data: prof, error: pErr } = await admin
    .from("profiles")
    .insert({ user_id: userId, department_code: dept, role, display_name: input.displayName ?? null, slack_user_id: slack })
    .select("id")
    .single();
  if (pErr || !prof) {
    // 部署のないログインユーザーを残さない
    const { error: delErr } = await admin.auth.admin.deleteUser(userId);
    throw new AdminUserError(
      `部署を登録できないため、作成したユーザーを${delErr ? "削除できませんでした（手動で削除してください）" : "削除しました"}: ${pErr?.message ?? "不明なエラー"}`,
    );
  }
  return { userId, profileId: prof.id as string };
}

export async function addSlackUser(
  admin: SupabaseClient,
  input: { slackUserId: string; department: string; role?: Role; displayName?: string },
): Promise<{ profileId: string }> {
  const slack = parse(slackIdSchema, input.slackUserId);
  const dept = department(input.department);
  const role = parse(roleSchema, input.role ?? "member");
  const { data, error } = await admin
    .from("profiles")
    .insert({ slack_user_id: slack, department_code: dept, role, display_name: input.displayName ?? null })
    .select("id")
    .single();
  if (error || !data) throw new AdminUserError(`Slack 利用者を登録できません: ${error?.message ?? "不明なエラー"}`);
  return { profileId: data.id as string };
}

async function findUserIdByEmail(admin: SupabaseClient, email: string): Promise<string> {
  for (let page = 1; page <= 50; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw new AdminUserError(`ユーザー一覧を取得できません: ${error.message}`);
    const u = data.users.find((x) => x.email?.toLowerCase() === email);
    if (u) return u.id;
    if (data.users.length < 200) break;
  }
  throw new AdminUserError(`ユーザーが見つかりません: ${email}`);
}

export async function setDepartment(
  admin: SupabaseClient,
  target: { email?: string; slackUserId?: string },
  change: { department?: string; role?: Role },
): Promise<void> {
  const patch: Record<string, string> = {};
  if (change.department) patch.department_code = department(change.department);
  if (change.role) patch.role = parse(roleSchema, change.role);
  if (!Object.keys(patch).length) throw new AdminUserError("変更する部署または権限を指定してください");

  let q = admin.from("profiles").update(patch);
  if (target.email) q = q.eq("user_id", await findUserIdByEmail(admin, parse(emailSchema, target.email.trim().toLowerCase())));
  else if (target.slackUserId) q = q.eq("slack_user_id", parse(slackIdSchema, target.slackUserId));
  else throw new AdminUserError("対象（メールアドレスまたは Slack ユーザー ID）を指定してください");
  const { data, error } = await q.select("id");
  if (error) throw new AdminUserError(`更新できません: ${error.message}`);
  if (!data?.length) throw new AdminUserError("対象の利用者が登録されていません");
}

export async function linkSlack(admin: SupabaseClient, email: string, slackUserId: string): Promise<void> {
  const userId = await findUserIdByEmail(admin, parse(emailSchema, email.trim().toLowerCase()));
  const { data, error } = await admin.from("profiles").update({ slack_user_id: parse(slackIdSchema, slackUserId) }).eq("user_id", userId).select("id");
  if (error) throw new AdminUserError(`紐付けできません: ${error.message}`);
  if (!data?.length) throw new AdminUserError("対象の利用者に部署が登録されていません");
}

export async function listProfiles(admin: SupabaseClient): Promise<ProfileSummary[]> {
  const { data, error } = await admin.from("profiles").select("id,user_id,slack_user_id,department_code,role").order("department_code");
  if (error) throw new AdminUserError(`一覧を取得できません: ${error.message}`);
  const emails = new Map<string, string>();
  const { data: users } = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
  for (const u of users?.users ?? []) if (u.email) emails.set(u.id, u.email);
  return (data ?? []).map((p) => ({
    profileId: p.id,
    userId: p.user_id,
    email: p.user_id ? (emails.get(p.user_id) ?? null) : null,
    slackUserId: p.slack_user_id,
    departmentCode: p.department_code,
    role: p.role,
  }));
}
