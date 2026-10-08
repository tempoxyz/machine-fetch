import { x402Client } from '@x402/core/client'
import { x402Fetch } from 'machine-fetch/adapters/x402'
import type { PaymentRequirement } from 'machine-fetch/interfaces'

const paid = x402Fetch(new x402Client())
if ((await (await paid('data:text/plain,ok')).text()) !== 'ok') throw new Error('x402 fetch failed')
paid.dispose()
const amount = (payment: PaymentRequirement) => payment.amount
void amount
