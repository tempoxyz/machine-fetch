/** Reads at a block no earlier than settlement, retrying bounded RPC visibility delays. */
export async function readSettledBalance(options: {
  minimumBlock: bigint
  head(): Promise<bigint>
  read(block: bigint): Promise<bigint>
  pause(): Promise<void>
}) {
  let failure: unknown = Error('Settlement block is not visible')
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const head = await options.head()
      if (head >= options.minimumBlock) return await options.read(head)
    } catch (error) {
      failure = error
    }
    if (attempt < 3) await options.pause()
  }
  throw failure
}

/** Returns only a known provider rejection category; never exposes arbitrary response content. */
export function quoteRejection(status: number, body: unknown) {
  if (status !== 400 || !body || typeof body !== 'object') return undefined
  const error = body as { errorCode?: unknown; code?: unknown; message?: unknown }
  if ((error.errorCode ?? error.code) === 'GAS_IMPACT_TOO_HIGH') return 'GAS_IMPACT_TOO_HIGH'
  if (error.message === 'strict is not supported for this origin chain')
    return 'STRICT_ORIGIN_UNSUPPORTED'
  return undefined
}
