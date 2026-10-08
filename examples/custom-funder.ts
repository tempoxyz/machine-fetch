import type { FundContext, Funder, PaymentRequirement } from 'machine-fetch/interfaces'

/** Creates a source whose treasury enforces funding policy and confirms the requested balance. */
export function treasuryFunder(
  treasury: Readonly<{
    ensureBalance(requirement: PaymentRequirement, context: FundContext): Promise<void>
  }>,
): Funder {
  return {
    name: 'treasury',
    resolve: (requirement) =>
      requirement.protocol === 'mpp' && requirement.method === 'tempo' ? requirement : undefined,
    async prepare(requirement, context) {
      await treasury.ensureBalance(requirement, context)
    },
  }
}
