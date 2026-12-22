# Prompt capture has a switch in the UI, behind Advanced, and it is live

Date: 2026-09-14, later the same day as an internal note. Branch `lane/dev-mode-capture-toggle` off `main` at `e02994e2c`. Operator: "can we have a switch on the UI (when developer mode is enabled) - to enable capture". Old tracker issue #730.

## What landed

A **Prompt capture** switch on Admin > Installation > Runtime (`/admin/gateway`), in the Advanced block directly under the Advanced / Dev / Flush Caches / Restart row. It reads and writes `diagnostics.promptCapture` through the ordinary owner-only config path and nothing else: `config.get` for the value and for the hash the write pins itself to, then `config.patch` with `baseHash` and `acknowledged_skills_loaded: true`, the same shape `DefaultEffortSection` and `ImagesSection` already use. No new persistence, no new RPC.

It is shown only while the Advanced toggle is on (`useDevMode`, the per-browser `aa-dev-mode` cookie). With Advanced off the component renders nothing and writes nothing, so **hiding the control is not switching the feature off**: an operator who turned capture on and then turned Advanced off still has capture on, and the config value is untouched.

## The switch was hot in the runtime and cold in the reload plan

The runtime half was already live, and the debug-switch work had proved it: `isPromptCaptureEnabled()` reads `diagnostics.promptCapture` off the runtime config snapshot, which a config write replaces in process, and the plugin loader's graph -- where the `llm_input` hook actually captures -- takes the shared `player-one.prompt-capture.switch.v1` cell or re-reads the config file within fifteen seconds. Nothing caches the answer past that.

What would have restarted the runtime anyway was `config-reload-plan.ts`. Its rules carry one `diagnostics` entry (`stuckSessionWarnMs`, `kind: "none"`) and no catch-all for the section, so `diagnostics.promptCapture` **matched no rule**, and an unmatched path defaults to `restartGateway` -- `config.patch` would have gone down its SIGUSR1 branch and re-execed the runtime on every flip of a debug switch. One rule fixes it:

```ts
{ prefix: "diagnostics.promptCapture", kind: "none" },
```

`kind: "none"` rather than `"hot"` because there is no action to take: no cache to flush, no watcher to restart. The patch then takes the no-restart branch, which also broadcasts `config.changed`.

Worth remembering as a general trap: **a new config key is restart-by-default**. The plan's default is deliberate and right, but it means every new key that is genuinely live needs its rule, and the symptom of forgetting is not an error -- it is a runtime restart nobody asked for, which on a live instance looks like a glitch rather than a bug.

## The UI learns the new value without a reload

`usePromptCaptureEnabled` used to be a one-shot module-scope cache, and its own comment said the value "does not change under a live page". It does now. The hook keeps the single-request cache (the sidebar, the admin overview, the admin search index and the route table all read the gate on one render) and adds a subscriber list: the first caller to mount installs ONE `config.changed` listener, a broadcast clears the cache and re-reads ONCE, and every caller is told. The runtime broadcasts `config.changed` to every connected client including the one that sent the patch (`server-broadcast.ts` has no scope guard on that event and does not exclude the sender), so the Observe nav entry and route appear or disappear on the page that flipped the switch.

`publishPromptCaptureEnabled(next)` is the same push from the writer itself, called straight after a successful patch, so the surfaces follow the operator's click even if the broadcast never arrives. Mutation-checked: stubbing it out turns the "brings the gated surfaces back without a page reload" test red.

The Prompt tab's capture panels need nothing: they read `promptCapture.enabled` off `prompt-config.inspect`, which is answered live per request.

## Tests

- `ui/src/test/prompt-capture-toggle.test.tsx` (new, 6): absent with Advanced off and no patch sent, present with it on (control), shows the config's value, writes a patch pinned to the hash it just read in both directions, the gated surfaces follow without a reload, a refused patch leaves the switch and the surfaces where they were.
- `ui/src/test/prompt-capture-gate.test.tsx`: one more case -- a `config.changed` broadcast updates every caller on ONE re-read.
- `runtime/src/gateway/config-reload.test.ts`: the switch is a no-op path, with `diagnostics.otel` as the control proving the rule is the exact key and not a `diagnostics` catch-all.

Both mutation-checked (drop the rule, drop the dev-mode gate, stub the publish -- each turns exactly one test red).

## What was left out

- **No owner/viewer gate in the UI, because there is none to use.** The web UI has no role model: `HelloPayload.auth.scopes` arrives and is only used for the device token, and no surface gates on it. The toggle is protected the way every other config-writing settings surface is -- it lives under `/admin`, and `config.patch` is `operator.admin`-scoped at the gateway, so a read-only operator client cannot write it. Such a client CAN currently see the control (`config.get` is a read scope) and would get a refusal toast. Giving the UI a real notion of its own scopes is a separate piece of work and would be the way to fix that properly.
- Not verified in a browser: no instance was driven for this.
- The shipped `admin-ui-pages` / `ui-admin` skills were not touched. They map pages, not individual controls, and a shipped-skill edit has its own procedure.
