/**
 * Declaration-emit contract: a consumer exporting values it built from machine-fetch/mppx with inferred types.
 * `pnpm check:package` emits declarations, so a type the entry does not name fails (TS2742).
 */
import { MppxFetch } from 'machine-fetch/mppx'
import type { Mppx } from 'mppx/client'

declare const mppx: Mppx.Mppx

export const fetchPaid = MppxFetch.create({ methods: [] })
export const client = MppxFetch.client(mppx)
export const extension = MppxFetch.extension()
