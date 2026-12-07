import { Document, HeadingLevel, Packer, Paragraph } from "docx";

/** テスト用の合成 Word 文書（講座配布データとは無関係の架空の内容） */
export type DocxSpec = {
  title?: string;
  headerLine?: string;
  sections?: { heading?: string; paragraphs?: string[]; bullets?: string[] }[];
};

export async function makeDocx(spec: DocxSpec): Promise<Uint8Array> {
  const children: Paragraph[] = [];
  if (spec.title) children.push(new Paragraph({ text: spec.title, heading: HeadingLevel.TITLE }));
  if (spec.headerLine) children.push(new Paragraph({ text: spec.headerLine }));
  for (const s of spec.sections ?? []) {
    if (s.heading) children.push(new Paragraph({ text: s.heading, heading: HeadingLevel.HEADING_2 }));
    for (const p of s.paragraphs ?? []) children.push(new Paragraph({ text: p }));
    for (const b of s.bullets ?? []) children.push(new Paragraph({ text: b, bullet: { level: 0 } }));
  }
  const buf = await Packer.toBuffer(new Document({ sections: [{ children }] }));
  return new Uint8Array(buf);
}
