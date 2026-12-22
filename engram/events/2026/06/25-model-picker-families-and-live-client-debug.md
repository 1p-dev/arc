# Model picker grouping (PROVIDER_FAMILIES) and debugging the live client

## OpenAI API and ChatGPT subscription were collapsed into one picker group
`ui/src/components/modelProviders.ts` `PROVIDER_FAMILIES` maps raw provider ids to display
families. It had `{ id: "openai", label: "ChatGPT", providers: ["openai", "openai-codex"] }`,
so the direct OpenAI API key (`openai`) and the ChatGPT subscription (`openai-codex`) both
showed under a single "ChatGPT" group. Symptom: after connecting an OpenAI API key the
operator reported "no OpenAI models anywhere" -- they were really under "ChatGPT",
indistinguishable from the subscription (and the two share gpt-5.x model ids, so you could
not tell which one served a pick, which matters for billing). Fix: split into two families
("OpenAI" for `openai`, "ChatGPT" for `openai-codex`). Lesson: do not collapse distinct
provider TYPES (per-token API vs OAuth subscription) into one display family.

## The picker pipeline (for future debugging)
`useConnectedModels` (`ui/src/monitors/hooks.ts`) fetches `models.list` (the full catalogue)
plus `onboard.status` (plus config.get) with `{}` params, builds `connectedSet` (providers
from onboard.status, skipping ONLY keyless curated config rows for anthropic/openai/openai-codex),
filters the catalogue to connected providers, then `groupModelsByFamily` groups them.
Refetches on mount, gateway reconnect, and `config.changed` (the gateway wires
`emitCatalogChanged` to a `config.changed` broadcast). Curated openai/anthropic/codex models
are ALWAYS in the catalogue (`model-catalog.ts`); picker visibility is credential-gated
UI-side, not in the catalogue.

## Debugging the live UI client
- The UI exposes **`window.gatewayClient`**. In the browser console (or Playwright
  `browser_evaluate`) you can call `gatewayClient.request("models.list", {})` /
  `"onboard.status"` with the UI's own operator scope. Fastest way to see exactly what the
  picker received and to replicate `connectedSet` against live data.
- Operator-scoped RPCs from a shell: `node debug/openclaw-test/rpc-debug.mjs <method>
  <params>` -- paired device, **dev-host is the default target**, grants operator.read/write.
  The shared-token CLI tool `debug/ws-rpc.cjs` connects as "cli" and is scope-limited
  (NO operator.read/write; only no-scope methods such as `health`).
- Radix menus open on pointerdown, not a synthetic `.click()`. In `browser_evaluate`,
  dispatch PointerEvents (pointerdown/pointerup) on the trigger to open the picker.

Related: an internal note, an internal note.
