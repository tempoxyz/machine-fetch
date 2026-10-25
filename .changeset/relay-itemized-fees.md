---
"machine-fetch": patch
---

Relay Protocol quotes declare Relay's itemized relayer and app fees as provider fees inside the input, validated against the source asset and the quoted input, so the cross-chain same-currency cap admits honest Relay quotes and still refuses undeclared markups. On OP-stack source chains (OP Mainnet, Base, and their Sepolia testnets) the Relay gas bound and the signing check include the L1 data fee.
