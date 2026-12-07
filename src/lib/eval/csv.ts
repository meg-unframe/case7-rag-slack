import { normalizeChars } from "@/lib/text/normalize";

/**
 * 配布 CSV（番号, 質問, 正解文書, 正解の根拠, 種別）の読み込み。
 * 配布データは Git 管理外（data/）。評価時に読むだけで、内容をコードには書かない。
 *
 * 種別の判定（正解文書の列から）:
 *   single: 1文書（例: doc1-alpha。拡張子なしのファイル名）
 *   multi : 複数文書（例: doc1 / doc3。ファイル名の先頭部分を「/」で区切る）
 *   none  : （記載なし）= 該当なし応答の検証
 *   rls   : （RLS検証）= 部署ごとの閲覧制限の検証
 */
export type QuestionKind = "single" | "multi" | "none" | "rls";

export type EvalQuestion = {
  no: number;
  question: string;
  /** 正解文書の参照（ファイル名の拡張子なし、またはその先頭部分） */
  expectedRefs: string[];
  evidence: string;
  category: string;
  kind: QuestionKind;
};

/** RFC 4180 相当の最小 CSV パーサ（ダブルクォート・改行入りの値に対応） */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const src = text.replace(/^﻿/, "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim()));
}

const REQUIRED = ["番号", "質問", "正解文書", "正解の根拠", "種別"] as const;

export function parseQuestions(text: string): EvalQuestion[] {
  const [header, ...body] = parseCsv(text);
  const idx = Object.fromEntries(REQUIRED.map((k) => [k, header?.indexOf(k) ?? -1])) as Record<(typeof REQUIRED)[number], number>;
  const missing = REQUIRED.filter((k) => idx[k] < 0);
  if (missing.length) throw new Error(`CSV に必要な列がありません: ${missing.join(", ")}`);

  return body.map((r) => {
    const doc = normalizeChars(r[idx["正解文書"]] ?? "").trim();
    let kind: QuestionKind;
    let expectedRefs: string[] = [];
    if (/RLS/i.test(doc)) kind = "rls";
    else if (/記載なし|該当なし/.test(doc) || !doc) kind = "none";
    else {
      expectedRefs = doc.split(/[/／,、]/).map((s) => s.trim()).filter(Boolean);
      kind = expectedRefs.length > 1 ? "multi" : "single";
    }
    const no = Number(r[idx["番号"]]);
    if (!Number.isInteger(no)) throw new Error(`番号が不正です: ${r[idx["番号"]]}`);
    return { no, question: r[idx["質問"]] ?? "", expectedRefs, evidence: r[idx["正解の根拠"]] ?? "", category: r[idx["種別"]] ?? "", kind };
  });
}

/** 文書のファイル名（source_key）が正解文書の参照に一致するか（拡張子なしの完全一致、または「参照-」で始まる） */
export function matchesRef(sourceKey: string, ref: string): boolean {
  const base = sourceKey.replace(/\.(pdf|docx)$/i, "");
  return base === ref || base.startsWith(`${ref}-`);
}
