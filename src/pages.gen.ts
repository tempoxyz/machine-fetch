// deno-fmt-ignore-file
// biome-ignore format: generated types do not need formatting
// prettier-ignore
import type { PathsForPages } from 'waku/router'

// prettier-ignore
type Page =
  | { path: '/concepts/control-flow'; render: 'static' }
  | { path: '/getting-started'; render: 'static' }
  | { path: '/'; render: 'static' }
  | { path: '/reference/core'; render: 'static' }
  | { path: '/reference/evm'; render: 'static' }
  | { path: '/reference/mppx'; render: 'static' }
  | { path: '/reference/presets'; render: 'static' }
  | { path: '/reference/relay-protocol'; render: 'static' }
  | { path: '/reference/relay'; render: 'static' }
  | { path: '/reference/tempo-stablecoin-dex'; render: 'static' }
  | { path: '/reference/x402'; render: 'static' }
  | { path: '/security'; render: 'static' }

// prettier-ignore
declare module 'waku/router' {
  interface RouteConfig {
    paths: PathsForPages<Page>
  }
  interface CreatePagesConfig {
    pages: Page
  }
}
