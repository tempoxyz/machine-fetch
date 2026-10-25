/**
 * Declaration-emit contract: a consumer exporting values it built from machine-fetch with inferred types.
 * `pnpm check:package` emits declarations, so a type the entry does not name fails (TS2742).
 */
import { MachineFetch, type Payment } from 'machine-fetch'

declare const client: Payment.Client

export const fetchPaid = MachineFetch.create({ client })
