# Vendored chatgpt-dot-bridge

Source: https://github.com/DaBinBinah/chatgpt-dot-bridge

Revision: `1d4289f37e4ca927465ed01d415993b3d4c945ae` (MIT; see LICENSE).

Only `constants.mjs`, `aeon-client.mjs`, `translator.mjs`, and the JWT metadata helpers from `auth.mjs` are included. Local changes:

- Remove credential-file access, OAuth refresh, and schema debug logging.
- Return an error for a missing or invalid previous response mapping rather than starting a fresh thread.
- Restrict protocol errors to fixed messages and types to prevent upstream errors leaking credentials.
- Apply a one-megabyte output stream queue limit; terminate and abort upstream when exceeded.

The CPA host HTTP implementation follows redirects internally; the worker can restrict the URL sent to the host but cannot inspect or restrict redirect hops. The host also invokes its request recorder with the original headers and body. A host-side redirect and log-redaction policy is required for stronger guarantees.
