import mammoth from "mammoth";
import { normalizeChars } from "@/lib/text/normalize";
import { IngestError, type Block, type ExtractedDocument } from "./types";

/**
 * Word(.docx) を mammoth で HTML 化し、見出しスタイル（h1–h6）を構造として使う。
 * Word は描画するまでページ番号が確定しないため、ページは null（捏造しない）。
 *
 *  - タイトル: 最初の h1（Word の「表題」スタイルも h1 にマップ）
 *  - 見出し  : それ以外の h1–h6。見出しスタイルが1つもない文書に限り「1. ○○」形式の短い段落を見出し扱い
 */
const STYLE_MAP = ["p[style-name='Title'] => h1:fresh", "p[style-name='表題'] => h1:fresh"];

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", nbsp: " " };

function htmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, e: string) => ENTITIES[e])
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)));
}

const NUMBERED_HEADING = /^(\d+(\.\d+)*\.?|第[0-9一二三四五六七八九十]+[章節])\s*\S.{0,40}$/;

export async function extractDocx(data: Uint8Array): Promise<ExtractedDocument> {
  let html: string;
  try {
    ({ value: html } = await mammoth.convertToHtml({ buffer: Buffer.from(data) }, { styleMap: STYLE_MAP }));
  } catch (e) {
    throw new IngestError("DOCX_UNREADABLE", "Word ファイルを開けません（破損、または .doc 形式の可能性）", { cause: e });
  }

  const raw: { tag: string; text: string }[] = [];
  for (const m of html.matchAll(/<(h[1-6]|p|li)\b[^>]*>([\s\S]*?)<\/\1>/g)) {
    // li の中の p は li 側で拾う
    const text = normalizeChars(htmlToText(m[2])).replace(/\s+/g, " ").trim();
    if (text) raw.push({ tag: m[1], text });
  }
  if (raw.length === 0) throw new IngestError("NO_TEXT", "Word 文書にテキストがありません");

  const hasHeadingStyles = raw.some((r) => /^h[1-6]$/.test(r.tag));
  let titleTaken = false;
  const blocks: Block[] = raw.map(({ tag, text }) => {
    const base = { text, pageStart: null, pageEnd: null };
    if (tag === "h1" && !titleTaken) {
      titleTaken = true;
      return { ...base, kind: "title" };
    }
    if (/^h[1-6]$/.test(tag)) return { ...base, kind: "heading" };
    if (tag === "li") return { ...base, kind: "list_item" };
    if (!hasHeadingStyles && NUMBERED_HEADING.test(text)) return { ...base, kind: "heading" };
    return { ...base, kind: "paragraph" };
  });

  return { sourceType: "docx", blocks, pageCount: null };
}
