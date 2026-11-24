
import re
def rep(p, old, new):
    s=open(p).read(); assert s.count(old)==1, (p, old[:60]); open(p,'w').write(s.replace(old,new))
rep('SPEC.md', """authorization is released and its operation ID may pay again, unless a later payment under the ID
has since passed preparation.""", """authorization is released and its operation ID may pay again, unless a later payment under the ID
has since passed preparation. A failure that may follow a sent payment is not released: the mppx
adapter counts a Tempo challenge that allows push mode (its \`methodDetails.supportedModes\` is absent
or includes \`push\`) as paid when credential creation fails, since mppx broadcasts that payment
before the credential exists, and reports the failure when the request settles.""")
rep('SPEC.md', """mppx selects native MPP or x402 challenges, creates their credentials, and retries requests.""", """mppx selects native MPP or x402 challenges, creates their credentials, and retries requests. Only a
challenge mppx marks as translated from an x402 response is read as x402; any other challenge,
whatever its ID, is read as the native challenge mppx signs. A native \`tempo\` or \`evm\` challenge
must name \`methodDetails.chainId\`, which is the chain mppx signs on; a top-level \`network\` or
\`chainId\` that differs from it is rejected with \`Policy.InvalidPaymentError\`.""")
rep('SPEC.md', """total cannot be bounded before signing: any payment whose intent is not \`charge\` is rejected with
\`Policy.InvalidPaymentError\`, with or without a ceiling.""", """total cannot be bounded before signing: any payment whose intent is not \`charge\` is rejected with
\`Policy.InvalidPaymentError\`, with or without a ceiling. Only the x402 \`exact\` scheme is a \`charge\`;
any other x402 scheme, such as a batch settlement that signs a deposit larger than its amount, has
the intent \`x402:<scheme>\` and is rejected the same way.""")
rep('SPEC.md', """has seen no deposit, is \`refunded\` once the saved order's output deadline, or for a deposit-address
quote signed on Tempo its quote expiry, is more than 60 seconds behind the local clock; otherwise it""", """has seen no deposit, is \`refunded\` once the saved order's output deadline, or for a deposit-address
quote signed on Tempo its quote expiry, is more than 60 seconds behind the local clock; a
deposit-address quote's order data is not validated, so its deadline is never read; otherwise it""")
rep('SECURITY.md', """charge, so sessions, subscriptions, and other intents are rejected.""", """charge, so sessions, subscriptions, and other intents are rejected, as is any x402 scheme other than
\`exact\`. Only a challenge mppx marks as translated from x402 is checked as x402, and a native Tempo
or EVM challenge is checked on the \`methodDetails.chainId\` mppx signs on.""")
rep('SECURITY.md', """was cancelled, may pay again; one that produced a credential may not.""", """was cancelled, may pay again; one that produced a credential may not. A Tempo payment that allows
push mode, which mppx sends before the credential exists, counts as paid when credential creation
fails.""")
open('.changeset/challenge-validation.md','w').write('''---
"machine-fetch": patch
---

The mppx adapter now reads a challenge as x402 only when mppx translated it from an x402 response, requires Tempo and EVM challenges to name \`methodDetails.chainId\`, and counts a Tempo push payment as paid when credential creation fails. x402 schemes other than \`exact\` are rejected as non-charge payments, and Relay status no longer reads a deposit-address quote's order deadline.
''')
