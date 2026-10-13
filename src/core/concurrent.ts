/**
 * Maps with bounded concurrency, isolating failures. Declined (undefined) results are dropped;
 * rejections are collected in completion order. Callers validate concurrency.
 */
export async function settleConcurrent<input, output>(
  values: readonly input[],
  concurrency: number,
  map: (value: input) => Promise<output | undefined>,
): Promise<Readonly<{ results: output[]; failures: unknown[] }>> {
  // Stryker disable next-line ArrayDeclaration: preallocation only avoids growth; filter drops holes either way
  const settled = new Array<output | undefined>(values.length)
  const failures: unknown[] = []
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(concurrency, values.length) }, async () => {
      while (next < values.length) {
        const index = next++
        try {
          settled[index] = await map(values[index] as input)
        } catch (cause) {
          failures.push(cause)
        }
      }
    }),
  )
  return { results: settled.filter((result) => result !== undefined), failures }
}

/** Preserves a sole failure as an error cause, or aggregates several. */
export function failureCause(failures: readonly unknown[], message: string): unknown {
  return failures.length > 1 ? new AggregateError(failures, message) : failures[0]
}
