import { FundingLimitError, type FundingRefusal, SourceBalanceError } from './errors.js'
import { assetKey } from './validate.js'

/**
 * The refusal needing the least among `error` and its causes, breadth first through `cause` and
 * `AggregateError.errors`. Limit refusals win over balance refusals unless `type` narrows them.
 * Amounts in different assets are not comparable, so only refusals in `asset`, or else in the
 * asset of the first refusal found, compete.
 */
export function cheapestRefusal<refusal extends FundingRefusal = FundingRefusal>(
  error: unknown,
  type?: (abstract new (...args: never[]) => refusal) | undefined,
  asset?: Readonly<{ network: string; asset: string }> | undefined,
): refusal | undefined {
  const found: FundingRefusal[] = []
  const seen = new Set<unknown>()
  const queue = [error]
  while (queue.length > 0) {
    const current = queue.shift()
    if (!(current instanceof Error) || seen.has(current)) continue
    seen.add(current)
    if (current instanceof FundingLimitError || current instanceof SourceBalanceError)
      found.push(current)
    // Stryker disable next-line ArrayDeclaration: non-Error entries are skipped, so filler changes nothing
    queue.push(current.cause, ...(current instanceof AggregateError ? current.errors : []))
  }
  const least = (candidates: readonly FundingRefusal[]) => {
    const [first] = candidates
    if (!first) return undefined
    const key = assetKey(asset ?? first)
    return candidates
      .filter((candidate) => assetKey(candidate) === key)
      .reduce<FundingRefusal | undefined>(
        (best, candidate) => (!best || candidate.required < best.required ? candidate : best),
        undefined,
      )
  }
  if (type) return least(found.filter((refusal) => refusal instanceof type)) as refusal | undefined
  return (least(found.filter((refusal) => refusal instanceof FundingLimitError)) ?? least(found)) as
    | refusal
    | undefined
}
