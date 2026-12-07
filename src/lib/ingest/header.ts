import { departmentFromName, type DepartmentCode } from "@/lib/departments";
import { IngestError, type Block, type DocumentHeader } from "./types";

/**
 * 文書冒頭の「部署: ○○ / 客先: ○○ / 作成: ○○年 / 機密度: ○○」の形式の行を読む。
 * 部署は明示された記載からのみ判定し、推測しない。
 */
const FIELD = (label: string) => new RegExp(`${label}\\s*:\\s*([^/|]+?)\\s*(?=/|\\||$)`);

/** 冒頭（最初の見出しより前）のブロックからヘッダ行を探す */
export function findHeaderBlock(blocks: Block[]): number {
  for (let i = 0; i < blocks.length; i++) {
    if (blocks[i].kind === "heading") break;
    if (FIELD("部署").test(blocks[i].text)) return i;
  }
  return -1;
}

/** 「人事」に加え「人事部」の表記も許容する（末尾「部」を除いた名称が完全一致する場合のみ） */
function resolveDepartment(label: string): DepartmentCode | undefined {
  return departmentFromName(label) ?? (label.endsWith("部") ? departmentFromName(label.slice(0, -1)) : undefined);
}

export function parseHeader(
  blocks: Block[],
  opts: { explicitDepartment?: DepartmentCode } = {},
): { header: DocumentHeader; headerIndex: number } {
  const idx = findHeaderBlock(blocks);
  const raw = idx >= 0 ? blocks[idx].text : "";
  const get = (label: string) => raw.match(FIELD(label))?.[1]?.trim() || undefined;
  const label = get("部署");

  let code: DepartmentCode | undefined;
  if (label) {
    code = resolveDepartment(label);
    if (!code) throw new IngestError("DEPARTMENT_UNKNOWN", `部署「${label}」は部署マスタにありません`);
  }
  if (opts.explicitDepartment) {
    if (code && code !== opts.explicitDepartment) {
      throw new IngestError(
        "DEPARTMENT_CONFLICT",
        `文書内の部署（${label}）と指定された部署（${opts.explicitDepartment}）が一致しません`,
      );
    }
    code = opts.explicitDepartment;
  }
  if (!code) {
    throw new IngestError("DEPARTMENT_MISSING", "文書に「部署: ○○」の記載がなく、部署も明示指定されていません");
  }

  return {
    headerIndex: idx,
    header: {
      departmentCode: code,
      departmentLabel: label ?? opts.explicitDepartment!,
      customer: get("客先"),
      createdYear: get("作成"),
      confidentiality: get("機密度"),
      raw,
    },
  };
}
