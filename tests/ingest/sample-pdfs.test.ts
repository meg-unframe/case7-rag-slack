import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { prepareDocument } from "@/lib/ingest/pipeline";

/**
 * 講座配布のサンプル PDF（data/docs/）の取り込み結果を、ローカル専用の期待値（data/expectations/sample-pdfs.json）と照合する。
 * どちらも配布データとその内容に由来するため Git 管理外（GitHub に置かない。D5-B）。
 * PDF・期待値・定型文の照合パターンのいずれかが無い環境（GitHub から clone した直後など）ではスキップする。
 */
const DIR = "data/docs";
const EXPECTATIONS = "data/expectations/sample-pdfs.json";
const BOILERPLATE = "data/config/boilerplate-patterns.json";

type Sample = { file: string; department: string; customer: string; year: string; sections: string[]; mustContain: string[] };
type Expectations = {
  confidentiality: string;
  titleSuffix: string;
  excludedBoilerplate: number;
  mustNotContain: string[];
  samples: Sample[];
};

const exp: Expectations | null = existsSync(EXPECTATIONS) ? (JSON.parse(readFileSync(EXPECTATIONS, "utf8")) as Expectations) : null;
const available = !!exp && exp.samples.length > 0 && exp.samples.every((s) => existsSync(`${DIR}/${s.file}`)) && existsSync(BOILERPLATE);

describe.skipIf(!available)("講座サンプル PDF（ローカル専用の期待値と照合）", () => {
  for (const s of exp?.samples ?? []) {
    describe(s.file, async () => {
      const doc = await prepareDocument(s.file, new Uint8Array(readFileSync(`${DIR}/${s.file}`)));
      const all = doc.chunks.map((c) => c.content).join("\n");

      it("部署をヘッダ「部署: ○○」から判定する", () => {
        expect(doc.header.departmentCode).toBe(s.department);
      });

      it("客先・作成年・機密度をメタデータとして読む", () => {
        expect(doc.header.customer).toBe(s.customer);
        expect(doc.header.createdYear).toBe(s.year);
        expect(doc.header.confidentiality).toBe(exp!.confidentiality);
      });

      it("タイトルを最大サイズの行から取る", () => {
        expect(doc.title.endsWith(exp!.titleSuffix)).toBe(true);
      });

      it("見出し単位でチャンクに分かれる", () => {
        expect(doc.chunks.map((c) => c.sectionTitle)).toEqual(s.sections);
        doc.chunks.forEach((c, i) => {
          expect(c.index).toBe(i);
          expect(c.content.startsWith(s.sections[i])).toBe(true);
        });
      });

      it("ページ番号（1ページ目）を保持する", () => {
        expect(doc.pageCount).toBe(1);
        for (const c of doc.chunks) expect([c.pageStart, c.pageEnd]).toEqual([1, 1]);
      });

      it("折り返しを連結し、重要な記述が欠けない", () => {
        for (const t of s.mustContain) expect(all).toContain(t);
      });

      it("康熙部首・部首補助が残らない", () => {
        expect(all).not.toMatch(/[⺀-⿟]/);
      });

      it("定型文を除外し、ヘッダ行・タイトルを本文に含めない", () => {
        expect(doc.excludedBoilerplate).toBe(exp!.excludedBoilerplate);
        for (const t of exp!.mustNotContain) expect(all).not.toContain(t);
        expect(all).not.toContain("機密度:");
      });

      it("Embedding 入力に文書タイトルと客先を前置する", () => {
        for (const c of doc.chunks) {
          expect(c.embeddingText).toContain(`文書: ${doc.title}`);
          expect(c.embeddingText).toContain(`客先: ${s.customer}`);
          expect(c.embeddingText.endsWith(c.content)).toBe(true);
        }
      });

      it("各チャンクが800文字以下", () => {
        for (const c of doc.chunks) expect(c.content.length).toBeLessThanOrEqual(800);
      });
    });
  }
});
