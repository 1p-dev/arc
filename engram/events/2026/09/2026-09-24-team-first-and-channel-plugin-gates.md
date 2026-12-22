> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Team first at intake (#767), and channel plugin gates on the Messaging page (#760)

2026-09-24, lane `{b767}` for `{a80}`, branch `lane/b767-760`.

## #767: why main skipped the paid-media specialist

The team's routing rules live on the operator-authored `team-skill` (its body and its shared notes), which an agent loads on demand. The always-loaded `nano-team` section only fired for "work outside your role", and main's role is to delegate, so main never read paid media as outside it and never loaded the page before starting the campaign intake. A second hole: `nano-team` told agents with no Team block in `AGENTS.md` to skip the section, and `team-management` never gave main its own Team block.

Operator ruling: no routing table in main's prompt every turn; stronger wording in the team skill, using the base-prompt router if it helps.

What shipped (`afb382efd`): `nano-team` says "Team first": before work a teammate may own (anything off your role, and for main any specialist work such as ads and campaigns, media or paid generation) load `team-skill`, and hand the work to the owner the page or its notes name before any intake question, domain skill or action. It also says main heads every team. `nano-common-router` carries one line before the domain routers that sends team members through the Team section first, so the rule is in front of the model at intake and keeps one home in `nano-team`. `team-management` gives main its own Team block when a team is created. Cost: about 350 bytes on every non-sandboxed agent's base prompt. Pins: `platform-tests/unit/nano-common-router.test.ts` ("team first at intake"), including the router line's position before the domain routers.

Not verified: whether the customer's main had a Team block in its `AGENTS.md` (the chat and the tenant were not read). There is no live model test for this; whether the wording is enough is only visible in real use.

## #760: channel plugin gates

`channels.status` only reported channel plugins that failed to load (`status === "error"`). A plugin kept out by a plugin setting is recorded by the loader as `status: "disabled"` with the reason in `PluginRecord.error`, so the card read as an ordinary "not set up" one. The Set up button handed a prompt to the site-assist panel with no feedback of its own, and the panel silently deduplicates a repeat of the same prompt from the same page (`lastAutoPrompt`) or holds it while "Connecting…".

What shipped (`a8031bc7a`):

- `config-state.ts` owns the gate vocabulary: `PLUGIN_GATE_REASONS` maps `plugins_disabled`, `denylist`, `disabled_in_config` and `not_in_allowlist` to the reason texts `resolveEnableState` returns; `pluginGateCode(reason)` reads a record's reason back as a code; `channelIdLiftingPluginGate` says when `channels.<id>.enabled: true` lifts the gate (a bundled chat channel kept out only by the allowlist, the case `resolveEffectiveEnableState` lets through).
- `channels.status` adds `available: false`, `disabledReason` and, when liftable, `enablePatch` (`{ channels: { <id>: { enabled: true } } }`) to a catalogue card no loaded or failed plugin serves. "bundled (disabled by default)" is not a gate: configuring the channel switches it on (boot auto-enable).
- The Messaging page: a liftable gate says "Switched off on this installation. Setting it up switches it on." and Set up writes `enablePatch` through the page's `config.get` plus `config.patch` path (shared `writeConfigPatch`) before handing setup over. The write restarts the gateway, because no reload rule matches a channel whose plugin is not loaded. A hard gate shows Off, "Off on this installation." plus the reason, and no Set up, Repair or Test. Set up and Repair are busy until the panel takes the prompt; `openWithPrompt` now returns `queued`, `already-sent` or `none`, and a repeat says it is already with the assistant.

dev-host, read-only, 2026-09-24: `plugins.allow` is `[acpx, player-one-models, email, voice-call, nostr]`, and only `channels.whatsapp`, `channels.telegram` and `channels.slack` carry `enabled: true`. So Discord, Signal, LINE, IRC and Google Chat are allowlist-gated there, and the pre-fix `channels.status` reports each as a plain `{"configured":false}`: the #760 premise reproduces on dev-host.

**The first fix missed the reported case, and dev-host showed it.** On dev-host at `36b90c802` (with `a8031bc7a`), those five cards still read plain, and only WhatsApp came back gated. The gateway loads only the plugins in its startup scope (`resolveGatewayStartupPluginIds` in `runtime/src/plugins/channel-plugin-ids.ts`: plugins for configured channels, plus enabled ones), so a built-in channel nobody has set up leaves no record in the active registry at all, disabled or otherwise. `getActivePluginRegistry()` is a scoped view; the full picture is only in the manifest registry. `node dist/entry.js plugins list --json` on dev-host (an unscoped CLI load, read-only) showed all five as `origin: bundled, status: disabled, error: "not in allowlist"`. WhatsApp on dev-host is a `config`-origin copy (a load path), which the allowlist keeps out and `channels.whatsapp.enabled` cannot lift, so its hard gate is correct: dev-host's WhatsApp is not loaded. The follow-up (`c2901e54e`) adds `resolveChannelPluginGates` beside the startup scope, with the same enable rule over the manifest registry. `channels.status` uses it for catalogue cards no record speaks for. A channel is gated only when every copy of its plugin is, and the patch is offered only when it lifts every copy. Cost: about 44 ms cold and 0.4 ms warm (60 s manifest cache).

Trap for gateway tests: the suite sets `PLAYER_ONE_BUNDLED_PLUGINS_DIR` to an empty temp dir (`test-helpers.server.ts`), so the manifest registry finds no bundled plugins unless a case writes one (`index.js` plus `openclaw.plugin.json` with `id`, `channels`, `configSchema`) and calls `clearPluginManifestRegistryCache()`.

After the follow-up deploys, the five cards on dev-host should read as liftable with no config change. Only look at them: Set up would write `channels.<id>.enabled: true` into dev-host's config. A hard gate shows on dev-host as WhatsApp.

## Current retrieval

- an internal note
- an internal note
