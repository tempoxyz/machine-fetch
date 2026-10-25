import type { Funder, Payment } from 'machine-fetch'

/** A token the treasury funds, with metadata from your own configuration, never the server. */
export type TreasuryToken = Readonly<{
  network: string
  asset: string
  currency: string
  decimals: number
}>

/**
 * Creates a funder for Tempo charges in configured tokens, whose treasury enforces funding policy
 * and confirms the requested balance.
 */
export function treasuryFunder(
  treasury: Readonly<{
    ensureBalance(requirement: Payment.Requirement, context: Funder.Context): Promise<void>
  }>,
  tokens: readonly TreasuryToken[],
): Funder.Funder {
  return {
    name: 'treasury',
    resolve(requirement) {
      if (
        requirement.protocol !== 'mpp' ||
        requirement.method !== 'tempo' ||
        requirement.intent !== 'charge'
      )
        return undefined
      const token = tokens.find(
        ({ network, asset }) =>
          network === requirement.network &&
          asset.toLowerCase() === requirement.asset.toLowerCase(),
      )
      if (!token) return undefined
      // Vouch only for values from configuration: a currency maxPayment trusts them.
      return {
        requirement: { ...requirement, currency: token.currency, decimals: token.decimals },
        trusted: ['currency', 'decimals'],
      }
    },
    async prepare(requirement, context) {
      await treasury.ensureBalance(requirement, context)
    },
  }
}
