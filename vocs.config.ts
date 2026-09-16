import { defineConfig } from 'vocs/config'

export default defineConfig({
  accentColor: 'light-dark(#000000, #ffffff)',
  checkDeadlinks: true,
  colorScheme: 'light dark',
  description: 'Fetch with explicit policy and automatic asset funding for MPP and x402 payments.',
  editLink: {
    link: 'https://github.com/tempoxyz/machine-fetch/edit/main/src/pages/:path',
    text: 'Suggest changes to this page',
  },
  outDir: 'docs-dist',
  sidebar: [
    {
      text: 'Introduction',
      items: [
        { text: 'Overview', link: '/' },
        { text: 'Getting started', link: '/getting-started' },
        { text: 'Control flow', link: '/concepts/control-flow' },
        { text: 'Security', link: '/security' },
      ],
    },
    {
      text: 'Core',
      items: [
        { text: 'machine-fetch', link: '/reference/core' },
        { text: 'Mppx', link: '/reference/mppx' },
        { text: 'x402', link: '/reference/x402' },
      ],
    },
    {
      text: 'Funding',
      items: [
        { text: 'Presets', link: '/reference/presets' },
        { text: 'EVM routes', link: '/reference/evm' },
        { text: 'Privy', link: '/reference/privy' },
        { text: 'Tempo stablecoin DEX', link: '/reference/tempo-stablecoin-dex' },
        { text: 'Relay', link: '/reference/relay' },
        { text: 'Relay Protocol', link: '/reference/relay-protocol' },
      ],
    },
  ],
  socials: [{ icon: 'github', link: 'https://github.com/tempoxyz/machine-fetch' }],
  title: 'machine-fetch',
  topNav: [
    { text: 'Docs', link: '/getting-started' },
    { text: 'GitHub', link: 'https://github.com/tempoxyz/machine-fetch' },
  ],
})
