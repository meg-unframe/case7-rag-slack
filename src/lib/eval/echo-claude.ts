import type { BetaMessage, ClaudeClient } from "@/lib/rag/answer";

/**
 * 段階A（外部 API なし）用の疑似 Claude。渡された各文書の本文を、その文書を出典として返す。
 * 「回答 = 検索で渡した文書の内容」になるため、数値・出典の照合や漏洩判定の仕組みを実データで通しで確認できる。
 * 実際の要約品質の評価には使わないこと（段階B で実 Claude を使う）。
 */
export function echoClaude(): ClaudeClient {
  return {
    beta: {
      messages: {
        async create(params) {
          const last = params.messages.at(-1)!;
          const docs = (Array.isArray(last.content) ? last.content : []).filter((b) => b.type === "document") as {
            source: { type: string; data?: string };
          }[];
          const content = docs.length
            ? docs.map((d, i) => ({
                type: "text",
                text: `${d.source.data ?? ""}\n`,
                citations: [{ type: "char_location", cited_text: (d.source.data ?? "").slice(0, 20), document_index: i, document_title: null, start_char_index: 0, end_char_index: 1, file_id: null }],
              }))
            : [{ type: "text", text: "該当なし", citations: null }];
          return {
            id: "msg_echo",
            type: "message",
            role: "assistant",
            model: "echo-claude",
            content,
            stop_reason: "end_turn",
            stop_sequence: null,
            stop_details: null,
            usage: { input_tokens: 0, output_tokens: 0 },
          } as unknown as BetaMessage;
        },
      },
    },
  };
}
