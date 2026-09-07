# Security

## Reporting

Report vulnerabilities privately through GitHub Security Advisories. Do not open a public issue.

## Trust model

`machine-fetch` treats payment challenges and API responses as untrusted input. It enforces local
policy before asking an upstream client to create a credential.

The EVM funding source executes only routes supplied by the application. It never executes a
router address, calldata, approval target, or transaction supplied by the paid server. Route
implementations are trusted code and must independently validate their contracts, approvals,
quotes, and chain.

The relay source contacts and executes only providers supplied by the application. Named adapters
are opt-in convenience integrations, not an endorsement or automatic trust grant. Relay quotes are
untrusted: adapters must validate source and destination accounts, assets, chains, exact output,
and operation identity. Execution callbacks own wallet signing and must validate every step they
submit. Never retry through another provider after ambiguous submission; reconcile the stable
operation ID first.

Configure only trusted origins, networks, and methods on the upstream payment client, and set a
`maxPayment` ceiling in production. Keep the default same-currency constraint unless explicit
price-risk handling exists. Prefer narrowly scoped wallet accounts and allowances.

## Sensitive data

Do not place private keys in source, request metadata, lifecycle events, or errors. Payment source
and observer implementations must not log credentials, signatures, or authorization headers.
