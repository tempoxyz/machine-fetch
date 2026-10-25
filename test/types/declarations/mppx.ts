/**
 * Declaration-emit contract: a consumer exporting values it built from machine-fetch/mppx with inferred types.
 * `pnpm check:package` emits declarations, so a type the entry does not name fails (TS2742).
 */
import { MachineFetch } from 'machine-fetch'
import { MppxFetch } from 'machine-fetch/mppx'
import type { Mppx } from 'mppx/client'

declare const mppx: Mppx.Mppx

export const client = MppxFetch.client(mppx)
export const fetchPaid = MachineFetch.create({ client })
export const extension = MppxFetch.extension()
