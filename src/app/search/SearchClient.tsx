"use client";

import { useState } from "react";
import type { AskResponseBody } from "@/lib/rag/http";

export type FacetOptions = {
  departments: { code: string; name: string }[];
  createdYears: string[];
  customers: string[];
};

const pages = (s: number | null, e: number | null) => (s === null ? "ページ情報なし" : e !== null && e !== s ? `p.${s}-${e}` : `p.${s}`);
const selectClass = "rounded border border-neutral-300 px-2 py-1.5 text-sm dark:border-neutral-700 dark:bg-neutral-900";

export function SearchClient({ facets }: { facets: FacetOptions }) {
  const [query, setQuery] = useState("");
  const [department, setDepartment] = useState("");
  const [createdYear, setCreatedYear] = useState("");
  const [customer, setCustomer] = useState("");
  const [pending, setPending] = useState(false);
  const [res, setRes] = useState<AskResponseBody | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setPending(true);
    setRes(null);
    try {
      const r = await fetch("/api/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query, filters: { department, createdYear, customer } }),
      });
      setRes((await r.json()) as AskResponseBody);
    } catch {
      setRes({ status: "server_error", message: "通信に失敗しました" });
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <form onSubmit={submit} className="flex flex-col gap-3">
        <textarea
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          rows={3}
          required
          maxLength={1000}
          placeholder="例: ○○案件で費用はどれだけ減った？"
          className="w-full rounded border border-neutral-300 px-3 py-2 dark:border-neutral-700 dark:bg-neutral-900"
        />
        <fieldset className="flex flex-wrap items-center gap-3 text-sm">
          <legend className="sr-only">絞り込み</legend>
          <label className="flex items-center gap-1">
            部署
            <select value={department} onChange={(e) => setDepartment(e.target.value)} className={selectClass}>
              <option value="">すべて</option>
              {facets.departments.map((d) => (
                <option key={d.code} value={d.code}>
                  {d.name}
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-1">
            作成年
            <select value={createdYear} onChange={(e) => setCreatedYear(e.target.value)} className={selectClass}>
              <option value="">すべて</option>
              {facets.createdYears.map((y) => (
                <option key={y}>{y}</option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-1">
            客先
            <select value={customer} onChange={(e) => setCustomer(e.target.value)} className={selectClass}>
              <option value="">すべて</option>
              {facets.customers.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </label>
          <button type="submit" disabled={pending || !query.trim()} className="ml-auto rounded bg-neutral-900 px-4 py-2 text-white disabled:opacity-50 dark:bg-neutral-100 dark:text-neutral-900">
            {pending ? "検索中…" : "検索"}
          </button>
        </fieldset>
      </form>

      {res && (
        <section aria-live="polite" className="flex flex-col gap-4">
          <div className={`whitespace-pre-wrap rounded border p-4 ${res.status === "answer" ? "border-neutral-300 dark:border-neutral-700" : "border-amber-400 bg-amber-50 dark:bg-amber-950"}`}>
            {res.message}
          </div>
          {"sources" in res && res.sources && res.sources.length > 0 && (
            <div>
              <h2 className="mb-2 text-sm font-semibold">出典</h2>
              <ol className="flex flex-col gap-1 text-sm">
                {res.sources.map((s) => (
                  <li key={s.n}>
                    [{s.n}] {s.documentTitle} / {s.sectionTitle ?? "見出しなし"} / {pages(s.pageStart, s.pageEnd)}
                  </li>
                ))}
              </ol>
            </div>
          )}
          {"results" in res && res.results && res.results.length > 0 && (
            <details className="text-sm">
              <summary className="cursor-pointer">検索結果（{res.results.length}件）</summary>
              <ul className="mt-2 flex flex-col gap-1">
                {res.results.map((r, i) => (
                  <li key={i}>
                    {r.documentTitle} / {r.sectionTitle ?? "見出しなし"} / {pages(r.pageStart, r.pageEnd)}（類似度 {r.similarity.toFixed(3)}
                    {r.createdYear ? `・${r.createdYear}` : ""}
                    {r.customer ? `・${r.customer}` : ""}）
                  </li>
                ))}
              </ul>
            </details>
          )}
        </section>
      )}
    </div>
  );
}
