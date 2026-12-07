import { getDocumentProxy } from "unpdf";
import { normalizeChars } from "@/lib/text/normalize";
import { joinWrapped } from "./reflow";
import { IngestError, type Block, type ExtractedDocument } from "./types";

/**
 * PDF をレイアウト情報（文字サイズ・x 座標・行の右端）からブロック列に変換する。
 *
 *  - タイトル: 1ページ目・最初の見出しより前で、本文サイズの 1.4 倍以上の行
 *  - 見出し  : 本文サイズより大きい（1.05 倍超）短い行
 *  - 箇条書き: 本文の左端より字下げされた行（配布 PDF は行頭記号が抽出されない）
 *  - 折り返し: 行の右端が右余白の手前「本文 1.2 文字分」以内 → 次行と連結
 */
type Line = { page: number; x: number; right: number; size: number; text: string };

const WRAP_TOLERANCE_CHARS = 1.2;
const LINE_Y_TOLERANCE = 2;

type TextItem = { str: string; transform: number[]; width: number; height: number };

async function readLines(data: Uint8Array): Promise<{ lines: Line[]; pageCount: number; pageWidth: number }> {
  let pdf;
  try {
    // pdf.js は渡したバッファを worker へ transfer（detach）するため、呼び出し元のデータを守るようコピーを渡す
    pdf = await getDocumentProxy(data.slice());
  } catch (e) {
    throw new IngestError("PDF_UNREADABLE", "PDF を開けません（破損・パスワード保護の可能性）", { cause: e });
  }
  const lines: Line[] = [];
  let pageWidth = 0;
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    pageWidth = Math.max(pageWidth, page.getViewport({ scale: 1 }).width);
    const content = await page.getTextContent();
    const items = (content.items as TextItem[]).filter((it) => typeof it.str === "string" && it.str !== "");

    // y 座標で行にまとめる（上→下）
    const rows: { y: number; items: TextItem[] }[] = [];
    for (const it of items) {
      const y = it.transform[5];
      const row = rows.find((r) => Math.abs(r.y - y) <= LINE_Y_TOLERANCE);
      if (row) row.items.push(it);
      else rows.push({ y, items: [it] });
    }
    rows.sort((a, b) => b.y - a.y);

    for (const row of rows) {
      row.items.sort((a, b) => a.transform[4] - b.transform[4]);
      const size = Math.max(...row.items.map((i) => i.height || Math.abs(i.transform[3])));
      let text = "";
      let prevEnd = -Infinity;
      for (const it of row.items) {
        const start = it.transform[4];
        // 別アイテム間に明確な隙間があり、どちらにも空白がなければ空白を補う（英文 PDF 向け）
        if (text && start - prevEnd > size * 0.25 && !/\s$/.test(text) && !/^\s/.test(it.str)) text += " ";
        text += it.str;
        prevEnd = start + it.width;
      }
      text = normalizeChars(text).replace(/\s+/g, " ").trim();
      if (!text) continue;
      lines.push({
        page: p,
        x: row.items[0].transform[4],
        right: Math.max(...row.items.map((i) => i.transform[4] + i.width)),
        size,
        text,
      });
    }
  }
  return { lines, pageCount: pdf.numPages, pageWidth };
}

/** 文字数で重み付けした最頻の文字サイズ = 本文サイズ */
function bodySize(lines: Line[]): number {
  const weight = new Map<number, number>();
  for (const l of lines) {
    const k = Math.round(l.size * 2) / 2;
    weight.set(k, (weight.get(k) ?? 0) + l.text.length);
  }
  return [...weight].sort((a, b) => b[1] - a[1])[0][0];
}

export async function extractPdf(data: Uint8Array): Promise<ExtractedDocument> {
  const { lines, pageCount, pageWidth } = await readLines(data);
  if (lines.length === 0) {
    throw new IngestError("NO_TEXT", "PDF からテキストを抽出できません（画像のみの PDF は OCR 非対応）");
  }

  const body = bodySize(lines);
  const bodyLines = lines.filter((l) => Math.abs(l.size - body) <= body * 0.05);
  const leftMargin = Math.min(...bodyLines.map((l) => l.x));
  // 左右対称の余白を仮定し、実測の右端がそれを超えていれば実測を使う
  const rightMargin = Math.max(pageWidth - leftMargin, ...bodyLines.map((l) => l.right));
  const wrapThreshold = rightMargin - body * WRAP_TOLERANCE_CHARS;

  const isTitleSize = (l: Line) => l.size >= body * 1.4;
  const isHeading = (l: Line) => l.size > body * 1.05 && l.text.length <= 60;
  // タイトル候補を除いた最初の見出し（タイトルはこれより前にある行に限る）
  const firstHeading = lines.findIndex((l) => isHeading(l) && !isTitleSize(l));

  const blocks: Block[] = [];
  // 直前の本文ブロックと、その最終行が右端まで達していたか（= 次行が続きか）
  let open: Block | null = null;
  let openWrapped = false;

  lines.forEach((l, i) => {
    const isTitle =
      l.page === 1 && (firstHeading === -1 || i < firstHeading) && isTitleSize(l) && !blocks.some((b) => b.kind === "title");
    if (isTitle || isHeading(l)) {
      open = null;
      blocks.push({ kind: isTitle ? "title" : "heading", text: l.text, pageStart: l.page, pageEnd: l.page });
      return;
    }
    if (open && openWrapped) {
      open.text = joinWrapped(open.text, l.text);
      open.pageEnd = l.page;
    } else {
      open = { kind: l.x > leftMargin + body * 0.5 ? "list_item" : "paragraph", text: l.text, pageStart: l.page, pageEnd: l.page };
      blocks.push(open);
    }
    openWrapped = l.right >= wrapThreshold;
  });

  return { sourceType: "pdf", blocks, pageCount };
}
