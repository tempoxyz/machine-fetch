# Stargate bridge and pay

Bridge Tempo pathUSD to EVM USDC through a local Stargate OFT, then pay an x402 API. The OFT and its
LZEndpointDollar are local stand-ins that emit Stargate's `OFTSent`; an off-chain stand-in delivers
from inventory and answers LayerZero Scan.

```bash
pnpm example:stargate-bridge
```

See [client.ts](./client.ts) and [setup](../README.md).
