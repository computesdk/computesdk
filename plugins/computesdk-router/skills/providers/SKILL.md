---
name: providers
description: Check the org's own provider keys (BYOK) and rates in ComputeSDK — see which providers have a key, whether it works, what each provider costs, and verify, remove, re-rate or cap a key. Use when the user asks about their provider keys, why a sandbox placed on a given provider, what a provider costs, or whether to use managed accounts or their own keys.
---

# ComputeSDK providers

Every sandbox and Actions job places either on one of ComputeSDK's managed
accounts, billed from the organization's prepaid credit, or on a provider key
the organization brought itself (BYOK), billed by that provider directly.
Managed accounts need no setup. Adding or rotating an organization's own key
happens in the ComputeSDK dashboard (or with `compute byok`), never in chat,
in every client.

## Read (every client)

- `providers_list` — every provider the org may bring a key for: `regions`,
  the key's state (`status` connected, unconfigured or error; masked
  `keyHint`; `lastCheckedAt`; `statusDetail`) and its rates. `rate` is what
  sandbox costs are reported at, `customRate` is the org's own (or null), and
  `platformRate` is the platform's. Quote prices per hour.
- `providers_get` — the same for one provider.
- `sandboxes_get_options` — managed accounts and own keys side by side, in
  the order the router tries them, with a price per size. Use it to answer
  "where would my sandbox run and what would it cost".
- `actions_list_providers` — the providers Actions can place on, with the
  effective `providerOrder`.

## Change (owners/admins only)

These five write tools are available in Claude and the other OAuth clients
(Cursor, Codex). They are turned off in ChatGPT: there, don't try or promise
to call them, and tell the user that key checks and removals, custom
reporting rates and concurrency limits are managed in the ComputeSDK
dashboard or with `compute byok`. The read tools above work in ChatGPT too.

- `providers_verify_key` places a real sandbox with the stored key to test
  it. It uses real compute: confirm first.
- `providers_remove_key` — new sandboxes and Actions jobs stop placing on
  that key. Live sandboxes keep the credential until they are destroyed.
  Confirm first.
- `providers_set_custom_rate` / `providers_clear_custom_rate` — the org's own
  reporting rate. It changes only how the org's costs are reported, never
  what the platform charges.
- `providers_set_concurrency_limit` — the most sandboxes the org runs on its
  own key for a provider at once (`maxConcurrent: null` removes the limit).
  Confirm first.

## Rules

- A key value never passes through chat. No tool reads or sets one: tell the
  user to add or rotate keys in the ComputeSDK dashboard or with
  `compute byok`.
- Never print, echo, or write secrets.
- A 403 with a permission message means the user is not an org owner or
  admin: say so, don't retry.
