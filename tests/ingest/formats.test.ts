import { describe, expect, it } from "vitest";
import { extractPdf } from "@/lib/ingest/extract-pdf";
import { prepareDocument } from "@/lib/ingest/pipeline";
import { makeDocx } from "../fixtures/make-docx";
import { makePdf } from "../fixtures/make-pdf";

describe("Word(.docx)", () => {
  it("見出しスタイルで区切り、部署・メタデータを読み、ページは null", async () => {
    const data = await makeDocx({
      title: "業務改善 報告書",
      headerLine: "部署: 業務 / 客先: 架空物流E / 作成: 2025年 / 機密度: 社内限",
      sections: [
        { heading: "1. 背景", paragraphs: ["倉庫の出荷作業に時間がかかっており、繁忙期に遅延が発生していた。"] },
        { heading: "2. 施策", bullets: ["ピッキング動線の見直しで歩行距離を三割削減", "ハンディ端末の導入で検品ミスを半減"] },
      ],
    });
    const doc = await prepareDocument("kaizen.docx", data);
    expect(doc.sourceType).toBe("docx");
    expect(doc.title).toBe("業務改善 報告書");
    expect(doc.header).toMatchObject({ departmentCode: "operations", customer: "架空物流E", confidentiality: "社内限" });
    expect(doc.chunks.map((c) => c.sectionTitle)).toEqual(["1. 背景", "2. 施策"]);
    expect(doc.chunks[1].content).toContain("・ピッキング動線の見直し");
    expect(doc.pageCount).toBeNull();
    for (const c of doc.chunks) expect([c.pageStart, c.pageEnd]).toEqual([null, null]);
  });

  it("部署の記載がなければ停止し、明示指定があれば取り込む", async () => {
    const data = await makeDocx({ title: "無記名文書", sections: [{ heading: "1. 内容", paragraphs: ["部署の記載がない文書の本文です。三十文字以上にしておきます。"] }] });
    await expect(prepareDocument("anon.docx", data)).rejects.toMatchObject({ code: "DEPARTMENT_MISSING" });
    const doc = await prepareDocument("anon.docx", data, { explicitDepartment: "administration" });
    expect(doc.header.departmentCode).toBe("administration");
  });

  it("見出しのない長文 Word も上限を守って分割", async () => {
    const long = Array.from({ length: 50 }, (_, i) => `見出しのない Word 文書の第${i + 1}文であり、分割の確認に用いる。`).join("");
    const data = await makeDocx({ headerLine: "部署: 管理", sections: [{ paragraphs: [long] }] });
    const doc = await prepareDocument("plain.docx", data);
    expect(doc.title).toBe("plain"); // タイトルが無ければファイル名（推測しない）
    expect(doc.chunks.length).toBeGreaterThan(1);
    for (const c of doc.chunks) expect(c.content.length).toBeLessThanOrEqual(800);
  });

  it("壊れた docx は DOCX_UNREADABLE", async () => {
    await expect(prepareDocument("broken.docx", new TextEncoder().encode("not a zip"))).rejects.toMatchObject({ code: "DOCX_UNREADABLE" });
  });
});

describe("PDF（合成・複数ページ）", () => {
  it("ページをまたいでも見出しとページ番号を正しく保持", async () => {
    const data = await makePdf([
      [
        { text: "Synthetic Report", size: 18 },
        { text: "1. Overview", size: 13 },
        { text: "The first section body is written on page one and is long enough." },
      ],
      [
        { text: "2. Details", size: 13 },
        { text: "The second section body is written on page two of the document." },
      ],
    ]);
    const ex = await extractPdf(data);
    expect(ex.pageCount).toBe(2);
    expect(ex.blocks.map((b) => [b.kind, b.text, b.pageStart])).toEqual([
      ["title", "Synthetic Report", 1],
      ["heading", "1. Overview", 1],
      ["paragraph", "The first section body is written on page one and is long enough.", 1],
      ["heading", "2. Details", 2],
      ["paragraph", "The second section body is written on page two of the document.", 2],
    ]);
    const doc = await prepareDocument("synthetic.pdf", data, { explicitDepartment: "it" });
    expect(doc.chunks.map((c) => [c.sectionTitle, c.pageStart, c.pageEnd])).toEqual([
      ["1. Overview", 1, 1],
      ["2. Details", 2, 2],
    ]);
  });

  it("抽出後も呼び出し元のバッファが壊れず、内容が違えばハッシュも違う", async () => {
    const a = await makePdf([[{ text: "1. A", size: 13 }, { text: "Body text of document A for hashing." }]]);
    const b = await makePdf([[{ text: "1. B", size: 13 }, { text: "Body text of document B for hashing." }]]);
    const lenBefore = a.byteLength;
    const da = await prepareDocument("a.pdf", a, { explicitDepartment: "it" });
    const db = await prepareDocument("b.pdf", b, { explicitDepartment: "it" });
    expect(a.byteLength).toBe(lenBefore);
    expect(da.contentHash).not.toBe(db.contentHash);
    expect((await prepareDocument("a.pdf", a, { explicitDepartment: "it" })).contentHash).toBe(da.contentHash);
  });

  it("字下げ行を箇条書きとして扱う", async () => {
    const data = await makePdf([[{ text: "1. List", size: 13 }, { text: "Intro paragraph line." }, { text: "first bullet item", x: 66 }, { text: "second bullet item", x: 66 }]]);
    const ex = await extractPdf(data);
    expect(ex.blocks.filter((b) => b.kind === "list_item").map((b) => b.text)).toEqual(["first bullet item", "second bullet item"]);
  });

  it("文字のない PDF は NO_TEXT、壊れた PDF は PDF_UNREADABLE", async () => {
    await expect(extractPdf(await makePdf([[]]))).rejects.toMatchObject({ code: "NO_TEXT" });
    await expect(extractPdf(new TextEncoder().encode("%PDF-broken"))).rejects.toMatchObject({ code: "PDF_UNREADABLE" });
  });
});

describe("非対応形式・サイズ", () => {
  it(".doc / .txt は UNSUPPORTED_TYPE", async () => {
    await expect(prepareDocument("old.doc", new Uint8Array(1))).rejects.toMatchObject({ code: "UNSUPPORTED_TYPE" });
    await expect(prepareDocument("memo.txt", new Uint8Array(1))).rejects.toMatchObject({ code: "UNSUPPORTED_TYPE" });
  });
  it("20MB 超は FILE_TOO_LARGE", async () => {
    await expect(prepareDocument("huge.pdf", new Uint8Array(20 * 1024 * 1024 + 1))).rejects.toMatchObject({ code: "FILE_TOO_LARGE" });
  });
});
