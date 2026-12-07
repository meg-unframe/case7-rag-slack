import { createClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { addSlackUser, addWebUser, AdminUserError, setDepartment } from "@/lib/admin/users";

/** 実際の supabase-js に疑似 fetch を渡し、管理 API・REST への要求を記録する（通信しない） */
function fakeAdmin(handler: (method: string, path: string, body: unknown) => { status: number; body: unknown }) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const path = url.pathname + url.search;
    calls.push({ method, path, body });
    const r = handler(method, path, body);
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { "Content-Type": "application/json" } });
  };
  const admin = createClient("http://localhost:54321", "test-secret", { global: { fetch }, auth: { persistSession: false, autoRefreshToken: false } });
  return { admin, calls };
}

const user = { id: "11111111-1111-1111-1111-111111111111", email: "a@example.com", aud: "authenticated", app_metadata: {}, user_metadata: {}, created_at: "" };

describe("addWebUser（管理者による利用者・部署登録）", () => {
  it("メール確認済みのユーザーを作成し、部署と権限を profiles に登録", async () => {
    const { admin, calls } = fakeAdmin((m, p) => {
      if (m === "POST" && p.startsWith("/auth/v1/admin/users")) return { status: 200, body: user };
      if (m === "POST" && p.startsWith("/rest/v1/profiles")) return { status: 201, body: { id: "prof-1" } };
      return { status: 404, body: {} };
    });
    const r = await addWebUser(admin, { email: "A@Example.com ", password: "correct-horse-battery", department: "hr", role: "admin", slackUserId: "U0123ABCD" });
    expect(r).toEqual({ userId: user.id, profileId: "prof-1" });
    const create = calls.find((c) => c.path.startsWith("/auth/v1/admin/users"))!;
    expect(create.body).toMatchObject({ email: "a@example.com", email_confirm: true });
    const prof = calls.find((c) => c.path.startsWith("/rest/v1/profiles"))!;
    expect(prof.body).toMatchObject({ user_id: user.id, department_code: "hr", role: "admin", slack_user_id: "U0123ABCD" });
    expect(JSON.stringify(r)).not.toContain("correct-horse");
  });

  it("部署の登録に失敗したら、作成したユーザーを削除して元に戻す", async () => {
    const { admin, calls } = fakeAdmin((m, p) => {
      if (m === "POST" && p.startsWith("/auth/v1/admin/users")) return { status: 200, body: user };
      if (m === "POST" && p.startsWith("/rest/v1/profiles")) return { status: 409, body: { code: "23505", message: "duplicate key" } };
      // supabase-js の deleteUser は対象を GET してから DELETE する
      if (m === "GET" && p.startsWith(`/auth/v1/admin/users/${user.id}`)) return { status: 200, body: user };
      if (m === "DELETE" && p.startsWith(`/auth/v1/admin/users/${user.id}`)) return { status: 200, body: {} };
      return { status: 404, body: {} };
    });
    await expect(addWebUser(admin, { email: "a@example.com", password: "correct-horse-battery", department: "hr" })).rejects.toThrow(/削除しました/);
    const del = calls.find((c) => c.method === "DELETE" && c.path.includes(user.id));
    expect(del?.body).toEqual({ should_soft_delete: false }); // 論理削除ではなく完全に削除

    // 削除にも失敗した場合は、手動削除が必要と分かるメッセージ
    const stuck = fakeAdmin((m, p) => {
      if (m === "POST" && p.startsWith("/auth/v1/admin/users")) return { status: 200, body: user };
      if (m === "POST" && p.startsWith("/rest/v1/profiles")) return { status: 409, body: { message: "duplicate key" } };
      return { status: 500, body: { message: "down" } };
    });
    await expect(addWebUser(stuck.admin, { email: "a@example.com", password: "correct-horse-battery", department: "hr" })).rejects.toThrow(/手動で削除/);
  });

  it("不正な入力は Supabase に送る前に拒否（部署・メール・短いパスワード・権限・Slack ID）", async () => {
    const { admin, calls } = fakeAdmin(() => ({ status: 500, body: {} }));
    const base = { email: "a@example.com", password: "correct-horse-battery", department: "hr" };
    await expect(addWebUser(admin, { ...base, department: "機密" })).rejects.toBeInstanceOf(AdminUserError);
    await expect(addWebUser(admin, { ...base, email: "not-an-email" })).rejects.toBeInstanceOf(AdminUserError);
    await expect(addWebUser(admin, { ...base, password: "short" })).rejects.toThrow(/12文字以上/);
    await expect(addWebUser(admin, { ...base, role: "owner" as never })).rejects.toBeInstanceOf(AdminUserError);
    await expect(addWebUser(admin, { ...base, slackUserId: "bob" })).rejects.toThrow(/Slack/);
    expect(calls).toHaveLength(0);
  });
});

describe("addSlackUser / setDepartment", () => {
  it("Slack のみの利用者を部署付きで登録（ログインユーザーは作らない）", async () => {
    const { admin, calls } = fakeAdmin((m, p) => (m === "POST" && p.startsWith("/rest/v1/profiles") ? { status: 201, body: { id: "prof-2" } } : { status: 404, body: {} }));
    await addSlackUser(admin, { slackUserId: "U0SLACK1", department: "it" });
    expect(calls.map((c) => c.path.split("?")[0])).toEqual(["/rest/v1/profiles"]);
    expect(calls[0].body).toMatchObject({ slack_user_id: "U0SLACK1", department_code: "it", role: "member" });
  });

  it("Slack ID で部署を変更。対象がいなければエラー", async () => {
    const ok = fakeAdmin((m) => (m === "PATCH" ? { status: 200, body: [{ id: "prof-2" }] } : { status: 404, body: {} }));
    await setDepartment(ok.admin, { slackUserId: "U0SLACK1" }, { department: "sales" });
    expect(ok.calls[0]).toMatchObject({ method: "PATCH", body: { department_code: "sales" } });
    expect(ok.calls[0].path).toContain("slack_user_id=eq.U0SLACK1");

    const none = fakeAdmin(() => ({ status: 200, body: [] }));
    await expect(setDepartment(none.admin, { slackUserId: "U0SLACK1" }, { department: "sales" })).rejects.toThrow(/登録されていません/);
    await expect(setDepartment(none.admin, { slackUserId: "U0SLACK1" }, {})).rejects.toThrow(/指定してください/);
  });
});
