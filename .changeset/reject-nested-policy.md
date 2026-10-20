---
"machine-fetch": patch
---

Reject the removed nested `policy` option with `Errors.InvalidConfigurationError` instead of silently dropping its limits, and keep every `RequestInit` field, including those of a `Request` or class-instance init, when removing `operationId`.
