# Vendored chatgpt-dot-bridge

Source: https://github.com/DaBinBinah/chatgpt-dot-bridge

Revision: `1d4289f37e4ca927465ed01d415993b3d4c945ae` (v0.2.10, MIT; see `LICENSE`).

`lib/` is an unmodified copy of that revision's `lib/` directory: `constants.mjs`,
`auth.mjs`, `aeon-client.mjs`, `translator.mjs`, and `store.mjs`. All five modules
import only Node.js built-ins, so the worker runs them without an install step.

The plugin does not use the bridge's Magpie entry points (`index.mjs`, `server.mjs`,
`opencode.mjs`, `page/`, `panel/`, `ui/`). Those serve a local gateway and web console
that CLIProxyAPI already provides. The worker imports `translator.mjs` for protocol
translation, `aeon-client.mjs` for the Dot transport, and `constants.mjs` for the
model catalogue.

Local behaviour that differs from the upstream entry points, applied by
`worker/index.mjs` rather than by editing the vendored files:

- Credentials come from the configured authentication file through the plugin, so the
  bridge's OAuth refresh and credential-file access paths are never called.
- Every upstream HTTP request goes through the CLIProxyAPI host callbacks, which
  restricts the worker to the Codex Cloud endpoint allowlist and lets the host apply
  its own proxy, timeout, and logging policy. The host follows redirects internally;
  the worker can only validate the first URL.
- Protocol errors returned to clients use fixed messages and status codes so upstream
  error text cannot leak credentials.

`store.mjs` is vendored for completeness; the plugin's own session correlation lives in
`worker/session.mjs`.
