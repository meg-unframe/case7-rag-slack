/**
 * 同時実行数を limit 以下に抑えて items を処理する（教材 Step 3: 同時5リクエスト）。
 *  - 結果は入力と同じ順序で返す
 *  - いずれかが失敗したら新しい処理は開始せず、実行中の処理が終わるのを待ってから最初のエラーを投げる
 *    （中断後に保存処理が走り続けないようにするため）
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!Number.isInteger(limit) || limit < 1) throw new Error(`limit は1以上の整数: ${limit}`);
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  let firstError: unknown;

  const worker = async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        results[i] = await fn(items[i], i);
      } catch (e) {
        if (!failed) {
          failed = true;
          firstError = e;
        }
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failed) throw firstError;
  return results;
}
