# The node exec host has its own policy: tools.exec.nodeHost

Date: 2026-09-06
Area: runtime exec routing, config schema, Sidekick full access
Ruling: an internal plan, gateway item 6

## What was found live

On dev-host a chat asked `exec` with `host: "node"` and got:

```
exec host not allowed (requested node; configured tools.exec.host=sandbox). Set tools.exec.host="node" ...
```

`resolveExecHostRouting` (runtime/src/agents/bash-tools.exec-host-routing.ts) refused any requested host that differed from the configured one, and `tools.exec.host` defaults to `sandbox`. The advice it gave was worse than the refusal: setting `tools.exec.host="node"` to run one command on the user's computer moves EVERY command there. So a paired Sidekick computer was unreachable on a default instance.

## The ruling and why

The other two hosts belong to the instance; the node does not. A paired Sidekick computer is the user's own machine, opted in by them, with its own local access-mode gate as the boundary. So it gets a policy of its own rather than sharing the default-host slot:

- `tools.exec.nodeHost: "allow" | "deny"`, default `allow`, with the per-agent override at `agents.list[].tools.exec.nodeHost` (same resolution path as `tools.exec.host`, in `resolveExecConfig` in runtime/src/agents/pi-tools.ts).
- Under `allow`, an explicit `host: "node"` routes to the node whatever the configured host is, and is decided BEFORE the #386 contradiction check: that condition is about this instance having no reachable host, and the user's computer is reachable, so a node request must not inherit it.
- Under `deny`, nothing new happens: the call falls through to the plain host-mismatch rule, so `deny` is exactly today's behaviour. A config that already sets `tools.exec.host="node"` keeps working under `deny`, because node then matches the configured host.
- `gateway` and no-host calls are untouched, including the #386 loop-breaker.

New refusal text (deny only):

```
exec host not allowed (requested node; tools.exec.nodeHost="deny"). Set tools.exec.nodeHost="allow" to let this agent run commands on the user's Sidekick computer, or omit host to run on <configuredHost>.
```

It names its own key, never `Set tools.exec.host="node"`, which keeps the #386 property (no refusal advises setting the host that is already refusing) and stops the fix that moves every command onto the user's machine.

## Gotchas for the next key added under tools.exec

- Four files carry a new key: `runtime/src/config/types.tools.ts`, `runtime/src/config/zod-schema.agent-runtime.ts` (`ToolExecBaseShape` feeds both `tools.exec` and `agents.list[].tools.exec`, so one line covers the per-agent override), `runtime/src/config/schema.help.ts` (help text, dotted path, global key only), then `pnpm config:schema:gen` for `schema.base.generated.ts`.
- `pnpm config:docs:gen` cannot be run for a single key right now: `runtime/.generated/config-baseline.{json,jsonl}` carries unrelated drift already on main (5,544 -> 5,657 paths, plus OpenClaw -> Easy help rewording), so a regeneration is 1,582 lines of somebody else's work. Restore both files from HEAD (`git show HEAD:<path> > <path>`, no checkout on this shared tree) and hand-add the row to docs/technical/reference/configuration.md instead. The baseline needs a deliberate regeneration commit of its own.
- There is an unrelated top-level `nodeHost` config section (gateway node host / browser proxy). `tools.exec.nodeHost` is a different key; grep hits in the docs table are mostly the other one.

## Verification

`pnpm tsgo` clean. Batched: bash-tools.exec-host-routing.test.ts, bash-tools.exec.path.test.ts, the five exec-host-node/exec-node suites (102 tests) and src/plugin-sdk/plugin-graph-budget.test.ts (12 tests), all passing. The routing tests now cover node allowed under configured sandbox and under configured gateway, node not blocked by the sandbox contradiction, node denied by policy with the new message, node still allowed under deny when node is the configured host, gateway still refused under a configured sandbox host under either policy, and no-host calls unchanged. The #386 property test sweeps the policy as a fourth dimension.

Not done here: the companion-side mode gate, and the `sidekick-use` skill (FULL-ACCESS.md item 7) which should say that `deny` is what a mode-independent refusal looks like.
