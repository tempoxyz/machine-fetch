/** The abort signal governing a Fetch call; an explicit `init.signal: null` opts out. */
export function requestSignal(
  input: RequestInfo | URL,
  init?: RequestInit,
): AbortSignal | undefined {
  if (init?.signal === null) return undefined
  return init?.signal ?? (input instanceof Request ? input.signal : undefined)
}
