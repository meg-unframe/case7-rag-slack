import type { DepartmentCode } from "@/lib/departments";

export type SourceType = "pdf" | "docx";

/** 抽出結果の最小単位。page は PDF のみ（Word は正確なページが取れないため null） */
export type Block = {
  kind: "title" | "heading" | "paragraph" | "list_item";
  text: string;
  pageStart: number | null;
  pageEnd: number | null;
};

export type ExtractedDocument = {
  sourceType: SourceType;
  blocks: Block[];
  pageCount: number | null;
};

export type DocumentHeader = {
  departmentCode: DepartmentCode;
  departmentLabel: string;
  customer?: string;
  createdYear?: string;
  confidentiality?: string;
  /** ヘッダ行の原文（監査・デバッグ用） */
  raw: string;
};

export type Chunk = {
  index: number;
  sectionTitle: string | null;
  /** DB に保存し回答の引用に使う本文（見出し + 本文） */
  content: string;
  /** Embedding 入力（文書タイトル・客先などの文脈を前置） */
  embeddingText: string;
  pageStart: number | null;
  pageEnd: number | null;
};

export type ChunkOptions = {
  maxChars: number;
  overlapChars: number;
  minChars: number;
};

/** 教材に指定がないための暫定値（README 参照） */
export const DEFAULT_CHUNK_OPTIONS: ChunkOptions = { maxChars: 800, overlapChars: 100, minChars: 30 };

export type IngestErrorCode =
  | "UNSUPPORTED_TYPE"
  | "FILE_TOO_LARGE"
  | "NO_TEXT"
  | "PDF_UNREADABLE"
  | "DOCX_UNREADABLE"
  | "DEPARTMENT_MISSING"
  | "DEPARTMENT_UNKNOWN"
  | "DEPARTMENT_CONFLICT"
  | "EMBEDDING_FAILED"
  | "EMBEDDING_DIMENSION"
  | "STORE_FAILED";

export class IngestError extends Error {
  constructor(
    readonly code: IngestErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "IngestError";
  }
}
