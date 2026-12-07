import { normalizeText } from "@/lib/text/normalize";

/** supabase/migrations/0001_foundation.sql の departments と一致させること */
export const DEPARTMENTS = [
  { code: "strategy", name: "戦略" },
  { code: "operations", name: "業務" },
  { code: "it", name: "IT" },
  { code: "hr", name: "人事" },
  { code: "sales", name: "営業" },
  { code: "administration", name: "管理" }, // 管理部（権限の role='admin' とは別）
] as const;

export type DepartmentCode = (typeof DEPARTMENTS)[number]["code"];

const byName = new Map<string, DepartmentCode>(DEPARTMENTS.map((d) => [d.name.toLowerCase(), d.code]));

export function isDepartmentCode(v: string): v is DepartmentCode {
  return DEPARTMENTS.some((d) => d.code === v);
}

/** 文書ヘッダの「部署: 人事」などの表示名から部署コードを引く（NFKC 後に比較） */
export function departmentFromName(name: string): DepartmentCode | undefined {
  return byName.get(normalizeText(name).trim().toLowerCase());
}

export function departmentName(code: DepartmentCode): string {
  return DEPARTMENTS.find((d) => d.code === code)!.name;
}
