import { LoginForm } from "./LoginForm";

export const metadata = { title: "ログイン | 社内ナレッジ検索" };

export default function LoginPage() {
  return (
    <main className="mx-auto flex min-h-screen max-w-sm flex-col justify-center gap-6 px-4">
      <h1 className="text-xl font-semibold">社内ナレッジ検索</h1>
      <LoginForm />
      <p className="text-xs text-neutral-500">アカウントは管理者が発行します。利用できない場合は管理者にお問い合わせください。</p>
    </main>
  );
}
