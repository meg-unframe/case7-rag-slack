import { redirect } from "next/navigation";
import { authorizeRequest } from "@/lib/auth/session";
import { departmentName, isDepartmentCode } from "@/lib/departments";
import { signOut } from "../login/actions";
import { SearchClient, type FacetOptions } from "./SearchClient";

export const metadata = { title: "検索 | 社内ナレッジ検索" };

export default async function SearchPage() {
  const auth = await authorizeRequest();
  if (!auth.ok) {
    if (auth.status === 401) redirect("/login");
    return <main className="mx-auto max-w-3xl px-4 py-10">{auth.reason}</main>;
  }

  // 自分の部署と、絞り込みの選択肢（部署別 RLS により自部署の文書だけが読める）
  const [{ data: profile }, { data: docs }] = await Promise.all([
    auth.supabase.from("profiles").select("department_code").eq("user_id", auth.user.id).maybeSingle(),
    auth.supabase.from("documents").select("department_code,metadata"),
  ]);
  const uniq = (xs: (string | null | undefined)[]) => [...new Set(xs.filter((x): x is string => !!x))].sort();
  const facets: FacetOptions = {
    departments: uniq((docs ?? []).map((d) => d.department_code)).map((code) => ({
      code,
      name: isDepartmentCode(code) ? departmentName(code) : code,
    })),
    createdYears: uniq((docs ?? []).map((d) => (d.metadata as Record<string, string> | null)?.created_year)),
    customers: uniq((docs ?? []).map((d) => (d.metadata as Record<string, string> | null)?.customer)),
  };
  const myDept = profile?.department_code;

  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-6 px-4 py-8">
      <header className="flex items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold">社内ナレッジ検索</h1>
          <p className="text-sm text-neutral-500">
            {myDept && isDepartmentCode(myDept) ? `所属: ${departmentName(myDept)}（自部署の文書のみ検索できます）` : "部署が登録されていません。管理者に登録を依頼してください。"}
          </p>
        </div>
        <form action={signOut}>
          <button className="text-sm text-neutral-500 underline">ログアウト</button>
        </form>
      </header>
      <SearchClient facets={facets} />
    </main>
  );
}
