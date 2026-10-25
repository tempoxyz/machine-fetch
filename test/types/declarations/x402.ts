/**
 * Declaration-emit contract: a consumer exporting values it built from machine-fetch/x402 with inferred types.
 * `pnpm check:package` emits declarations, so a type the entry does not name fails (TS2742).
 */
import { x402Client } from '@x402/core/client'
import { MachineFetch } from 'machine-fetch'
import { X402Fetch } from 'machine-fetch/x402'

export const client = X402Fetch.client(new x402Client())
export const fetchPaid = MachineFetch.create({ client })
