import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isBoilerplate, loadBoilerplatePatterns } from "@/lib/ingest/boilerplate";
import { buildChunks } from "@/lib/ingest/chunk";
import { parseHeader } from "@/lib/ingest/header";
import { joinWrapped, splitSentences } from "@/lib/ingest/reflow";
import { IngestError, type Block } from "@/lib/ingest/types";
import { normalizeChars, normalizeText } from "@/lib/text/normalize";

const p = (text: string, kind: Block["kind"] = "paragraph", page: number | null = 1): Block => ({
  kind,
  text,
  pageStart: page,
  pageEnd: page,
});

describe("normalize", () => {
  it("康熙部首を NFKC で戻す", () => {
    expect(normalizeChars("銀⾏の⼈件費と⽅針")).toBe("銀行の人件費と方針");
  });
  it("NFKC 対象外の部首補助（⻑ など）も戻す", () => {
    expect(normalizeChars("⻑く ⻄日本 ⻘い ⻝事")).toBe("長く 西日本 青い 食事");
  });
  it("全角英数・全角括弧を半角に、全角空白を詰める", () => {
    expect(normalizeText("ＤＸ（推進）　提案")).toBe("DX(推進) 提案");
  });
  it("「〜」は変えない（質問の表記と一致させる）", () => {
    expect(normalizeChars("2〜4年目")).toBe("2〜4年目");
  });
});

describe("reflow", () => {
  it("日本語どうしは空白なしで連結", () => {
    expect(joinWrapped("受付業", "務の効率化")).toBe("受付業務の効率化");
  });
  it("英数字どうしは空白で連結", () => {
    expect(joinWrapped("Nimbus", "Engine")).toBe("Nimbus Engine");
    expect(joinWrapped("(DX)", "推進")).toBe("(DX)推進");
  });
  it("文を句点で分割", () => {
    expect(splitSentences("一文目。二文目！三文目")).toEqual(["一文目。", "二文目！", "三文目"]);
  });
});

describe("header（部署は明示情報のみ）", () => {
  const blocks = (line: string) => [p("タイトル", "title"), p(line), p("1. 概要", "heading"), p("本文")];

  it("「部署: 業務」→ operations、他の項目も読む", () => {
    const { header, headerIndex } = parseHeader(blocks("部署: 業務 / 客先: 架空社 / 作成: 2025年 / 機密度: 社内限"));
    expect(header).toMatchObject({ departmentCode: "operations", customer: "架空社", createdYear: "2025年", confidentiality: "社内限" });
    expect(headerIndex).toBe(1);
  });
  it("「人事部」表記も完全一致で受け付ける", () => {
    expect(parseHeader(blocks("部署: 人事部")).header.departmentCode).toBe("hr");
  });
  it("部署マスタにない部署は停止", () => {
    expect(() => parseHeader(blocks("部署: 総務"))).toThrowError(expect.objectContaining({ code: "DEPARTMENT_UNKNOWN" }));
  });
  it("部署の記載がなければ停止（推測しない）", () => {
    expect(() => parseHeader([p("タイトル", "title"), p("1. 概要", "heading"), p("人事制度について")])).toThrowError(
      expect.objectContaining({ code: "DEPARTMENT_MISSING" }),
    );
  });
  it("見出しより後の「部署:」は採用しない", () => {
    expect(() => parseHeader([p("1. 概要", "heading"), p("部署: 人事")])).toThrow(IngestError);
  });
  it("明示指定のみでも取り込める / 記載と食い違えば停止", () => {
    expect(parseHeader([p("本文")], { explicitDepartment: "administration" }).header.departmentCode).toBe("administration");
    expect(() => parseHeader(blocks("部署: IT"), { explicitDepartment: "hr" })).toThrowError(
      expect.objectContaining({ code: "DEPARTMENT_CONFLICT" }),
    );
  });
});

describe("boilerplate（照合パターンはローカル設定ファイルから読む）", () => {
  // 配布データの定型文はコードに書かないため、架空の注記で検証する
  const patterns = [/^架空の注記: この文書は検証用です。?$/];
  it("パターンに文全体が一致する注記だけを除外対象にする", () => {
    expect(isBoilerplate("架空の注記: この文書は検証用です。", patterns)).toBe(true);
    expect(isBoilerplate("  架空の注記: この文書は検証用です  ", patterns)).toBe(true);
    expect(isBoilerplate("本書はサンプルです。", patterns)).toBe(false);
    expect(isBoilerplate("架空の注記: この文書は検証用です。以下が本文。", patterns)).toBe(false);
  });
  it("設定ファイルから正規表現の文字列を読み込む。ファイルが無ければ除外しない", () => {
    const dir = mkdtempSync(join(tmpdir(), "boilerplate-"));
    const file = join(dir, "patterns.json");
    writeFileSync(file, JSON.stringify({ patterns: ["^架空の注記: この文書は検証用です。?$"] }));
    const loaded = loadBoilerplatePatterns(file);
    expect(loaded).toHaveLength(1);
    expect(isBoilerplate("架空の注記: この文書は検証用です。", loaded)).toBe(true);
    expect(loadBoilerplatePatterns(join(dir, "missing.json"))).toEqual([]);
    expect(isBoilerplate("架空の注記: この文書は検証用です。", loadBoilerplatePatterns(join(dir, "missing.json")))).toBe(false);
  });
  it("形式が不正な設定ファイルはエラー", () => {
    const dir = mkdtempSync(join(tmpdir(), "boilerplate-"));
    const file = join(dir, "bad.json");
    writeFileSync(file, JSON.stringify({ patterns: [1, 2] }));
    expect(() => loadBoilerplatePatterns(file)).toThrow(/形式が不正/);
  });
});

describe("chunk", () => {
  const meta = { title: "架空文書", customer: "架空社" };
  const opts = { maxChars: 800, overlapChars: 100, minChars: 30 };

  it("見出しがない長文も 800 文字以下に分割し、100 文字以内で重ねる", () => {
    const sentences = Array.from({ length: 60 }, (_, i) => `これは見出しのない文書の${i + 1}番目の文で、分割の検証に使う。`);
    const chunks = buildChunks([p(sentences.join(""))], meta, opts);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.content.length).toBeLessThanOrEqual(800);
      expect(c.sectionTitle).toBeNull();
    }
    // 全文が欠けずに含まれる
    for (const s of sentences) expect(chunks.some((c) => c.content.includes(s))).toBe(true);
    // 重複: 次チャンクの先頭行は、前チャンクの末尾 100 文字以内に含まれる
    for (let i = 1; i < chunks.length; i++) {
      const head = chunks[i].content.split("\n")[0];
      expect(head.length).toBeGreaterThan(0);
      expect(chunks[i - 1].content.slice(-100)).toContain(head);
    }
  });

  it("句点のない超長文も文字数で切って上限を守る", () => {
    const chunks = buildChunks([p("あ".repeat(2000))], meta, opts);
    for (const c of chunks) expect(c.content.length).toBeLessThanOrEqual(800);
    expect(chunks.map((c) => c.content.replace(/\n/g, "")).join("").length).toBeGreaterThanOrEqual(2000);
  });

  it("長いセクションの2つ目以降に「見出し（続き）」を付ける", () => {
    const body = Array.from({ length: 40 }, (_, i) => `・項目${i}について詳しく説明するための箇条書きの一行です。`);
    const chunks = buildChunks([p("2. 詳細", "heading"), ...body.map((b) => p(b.slice(1), "list_item"))], meta, opts);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0].content.startsWith("2. 詳細\n")).toBe(true);
    for (const c of chunks.slice(1)) expect(c.content.startsWith("2. 詳細（続き）\n")).toBe(true);
    for (const c of chunks) expect(c.content.length).toBeLessThanOrEqual(800);
  });

  it("30 文字未満のセクションは次のセクションに結合（末尾は前に結合）", () => {
    const chunks = buildChunks(
      [
        p("1. 短い", "heading"),
        p("短文。"),
        p("2. 普通", "heading"),
        p("これは三十文字以上ある普通の長さの本文で、単独のチャンクになる。"),
        p("3. 末尾", "heading"),
        p("短い。"),
      ],
      meta,
      opts,
    );
    expect(chunks).toHaveLength(1);
    expect(chunks[0].sectionTitle).toBe("1. 短い / 2. 普通 / 3. 末尾");
    expect(chunks[0].content).toContain("2. 普通");
  });

  it("ページ範囲を保持し、ページ不明（Word）は null", () => {
    const pdf = buildChunks([p("1. A", "heading", 1), p("一ページ目の本文がここにあり三十文字を超えるようにする。", "paragraph", 1), p("二ページ目に続く本文。", "paragraph", 2)], meta, opts);
    expect([pdf[0].pageStart, pdf[0].pageEnd]).toEqual([1, 2]);
    const word = buildChunks([p("1. A", "heading", null), p("Word の本文はページ番号を持たないので null のままにする。", "paragraph", null)], meta, opts);
    expect([word[0].pageStart, word[0].pageEnd]).toEqual([null, null]);
  });
});
