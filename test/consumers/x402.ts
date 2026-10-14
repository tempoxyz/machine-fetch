import { x402Client } from '@x402/core/client'
import { x402Fetch } from 'machine-fetch/adapters/x402'
import type { Funder, PaymentRequirement } from 'machine-fetch/interfaces'

const paid = x402Fetch(new x402Client())
if ((await (await paid('data:text/plain,ok')).text()) !== 'ok') throw new Error('x402 fetch failed')
paid.dispose()
const amount = (payment: PaymentRequirement) => payment.amount
void amount

const plain: Funder = { name: 'plain', prepare: () => undefined }
const contextual: Funder<{ autoSwap: false }> = {
  name: 'contextual',
  prepare: () => ({ context: { autoSwap: false } }),
}
void (() => x402Fetch(new x402Client(), { funders: [plain] }))
// @ts-expect-error x402 credential creation accepts no funder context.
void (() => x402Fetch(new x402Client(), { funders: [contextual] }))
