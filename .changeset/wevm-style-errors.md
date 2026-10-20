---
"machine-fetch": patch
---

Give every failure its own error class, in the style of viem and Mppx.

Added:

- `DisposedError`, `InvalidConfigurationError`, `InvalidPaymentError`, and `LimitExceededError`, so
  each code has exactly one class.
- `shortMessage`, `hint`, `docsUrl`, `details`, and `metaMessages` on every error. `message` renders
  the summary, context lines, the hint, and a link to the error reference; a `cause` message is never
  copied into it.
- `walk()` on every error to find the deepest cause, or the first one a predicate accepts.
- `MachineFetchErrorType` and one `…ErrorType` per class, narrowed by `name`.

Breaking:

- Invalid options and API misuse throw `InvalidConfigurationError` instead of a
  `PaymentPolicyError`, `FundingError`, or `MachineFetchError` with code `INVALID_CONFIGURATION`.
  `PolicyErrorCode` and `FundingErrorCode` no longer include `INVALID_CONFIGURATION`, and
  `FundingError` no longer accepts it as a `code`.
- `PaymentPolicyError` is abstract: policy rejections throw `LimitExceededError` or
  `InvalidPaymentError`, both of which remain `instanceof PaymentPolicyError`.
- A disposed wrapper throws `DisposedError`, still `instanceof MachineFetchError`.
- `error.message` now spans several lines; compare `error.shortMessage` for the summary alone.
