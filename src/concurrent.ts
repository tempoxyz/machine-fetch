/** Maps with bounded concurrency while preserving input order. Callers validate concurrency. */
export async function mapConcurrent<input, output>(
  values: readonly input[],
  concurrency: number,
  map: (value: input) => Promise<output>,
): Promise<output[]> {
  const results = new Array<output>(values.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(concurrency, values.length) }, async () => {
      while (next < values.length) {
        const index = next++
        results[index] = await map(values[index] as input)
      }
    }),
  )
  return results
}
