import { PDFDocument, StandardFonts } from "pdf-lib";

/**
 * テスト用の合成 PDF（英字のみ: 標準フォントは日本語を埋め込めないため）。
 * 各ページに「サイズ付きの行」を上から順に描画する。空配列のページは文字なし（画像のみ PDF 相当）。
 */
export type PdfLine = { text: string; size?: number; x?: number };

export async function makePdf(pages: PdfLine[][]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const lines of pages) {
    const page = doc.addPage([612, 792]);
    let y = 740;
    for (const l of lines) {
      const size = l.size ?? 11;
      page.drawText(l.text, { x: l.x ?? 50, y, size, font });
      y -= size * 2;
    }
  }
  return doc.save();
}
