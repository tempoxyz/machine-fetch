/**
 * Maps with bounded concurrency, isolating failures. Declined (undefined) results are dropped;
 * rejections are collected in input order, whatever order they settle in, so a caller reading the
 * first failure gets the same one every run. Callers validate concurrency.
 */
export async function settleConcurrent<input, output>(
  values: readonly input[],
  concurrency: number,
  map: (value: input) => Promise<output | undefined>,
): Promise<Readonly<{ results: output[]; failures: unknown[] }>> {
  // Stryker disable next-line ArrayDeclaration: preallocation only avoids growth; filter drops holes either way
  const settled = new Array<output | undefined>(values.length)
  // Stryker disable next-line ArrayDeclaration: preallocation only avoids growth; flat drops holes either way
  const failures = new Array<readonly [unknown]>(values.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(concurrency, values.length) }, async () => {
      while (next < values.length) {
        const index = next++
        try {
          settled[index] = await map(values[index] as input)
        } catch (cause) {
          // Boxed, so a rejection with undefined is still kept.
          failures[index] = [cause]
        }
      }
    }),
  )
  return {
    results: settled.filter((result) => result !== undefined),
    // `flat` skips the holes left by successes and unboxes each failure.
    failures: failures.flat(),
  }
}

/** Preserves a sole failure as an error cause, or aggregates several. */
export function failureCause(failures: readonly unknown[], message: string): unknown {
  return failures.length > 1 ? new AggregateError(failures, message) : failures[0]
}
