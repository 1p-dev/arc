---
name: tool-author-alias
parent: tool-author
tier: deferred
description: The alias kind of dynamic tool -- wrap an EXISTING platform tool with pinned args and a narrow input map, no HTTP, no shim, no secret. Load from tool-author when the capability already exists as a registered tool. Holds the alias definition shape, its checklist, and a worked example.
metadata:
  openclaw:
    emoji: "\U0001F517"
    always: false
---

# Alias dynamic tools

For capabilities the platform **already has as a registered tool**. The
alias wraps that target tool with author-pinned arguments and a narrow
caller-input map; the target executes in-process under YOUR identity.
There is no HTTP, no localhost shim, no secret slot, no service to keep
alive -- the credential (e.g. an OAuth) never leaves where it already
lives.

# Impl shape

```
impl: {
  kind: "alias",
  target: "<registered tool name>",   // must be alias-allowlisted
  pinned: { calendarId: "primary" },  // author-fixed args -- ALWAYS win
  map:    { days: "lookaheadDays" },  // caller input -> target parameter
  timeout_ms: 20000                   // optional, default 20s
}
```

Argument flow at call time: mapped caller inputs first, then `pinned`
on top (pinned always wins -- a caller can never override an
author-fixed argument). **Unmapped caller fields never reach the target
at all.** The result flows through the same `response.fields` whitelist
as every dynamic tool.

# Alias checklist

1. **Target must be allowlisted.** Only tools on the alias-target
   allowlist can be wrapped -- never exec/vault/serve_file-class tools.
   `tool_create` rejects a non-allowlisted target
   (`unaliasable_target`), and the executor re-checks at call time. If
   the target you need isn't allowlisted, that's an operator/platform
   decision -- ask, don't work around it with an HTTP shim.
2. **Pin everything the caller has no business choosing.** The pinned
   set is what makes the alias NARROWER than the target: pin the
   calendar id, the account, the fixed filter. An alias that pins
   nothing and maps everything is just the target with a new name --
   that's not a design, redesign it.
3. **Map only what the caller genuinely needs to vary.** Every map
   entry is caller-controlled input reaching a platform tool -- keep the
   mapped set minimal and constrain each field hard in `input_schema`
   (enum / pattern / min / max).
4. **Response whitelist still does the privacy work.** The target may
   return rich objects (event titles, attendee emails, raw rows). List
   only the paths the agent needs -- e.g. busy start/end but never event
   summaries.
5. **No template placeholders.** Pinned values are literals; caller
   input flows only through `map`. `{{input.x}}` anywhere in an alias
   impl is rejected at validation.
6. **tool_test is still mandatory.** Dry-run shows the resolved target
   args + which caller fields get dropped; live runs the real target
   and the real projection. The tool stays invisible and unusable to
   its targets until the live test passes -- same lifecycle as every
   dynamic tool.

# The target allowlist

Only tools on `ALIAS_TARGET_ALLOWLIST`
(`plugin/src/dynamic-tools/alias-targets.ts`) can be wrapped. **v1 is
deliberately tiny** -- two instance-global read tools:

- `env_info` -- non-secret instance facts (public URL, domain, build).
- `list_flows` -- this instance's flow catalogue.

The admission bar is strict on purpose: the alias runs OWNER-side, so a
target is only safe if its output is (a) non-secret, (b) instance-global
-- NOT dependent on which agent/session calls it (that rules out
`chat_info` / `whoami`: under the loopback they'd return the owner's
context, not the caller's), and (c) not pivotable to another principal
(that rules out `agents_list`: its `agentId` / `all` args would let a jailed
caller read any agent's private config as owner). If the capability you
need isn't listed, that's an operator/platform decision -- ask; do not
reach for an HTTP shim to route around it.

# Example

**Requirement:** a support bot should be able to state which instance it
is running on when filing a report, without any host access.

```
tool_create({ definition: {
  name: "sandbox_instance_info",
  description: "Return this instance's public URL and build version. Call when you need to identify which deployment you are on for a report.",
  input_schema: { type: "object", additionalProperties: false, properties: {} },
  impl: {
    kind: "alias",
    target: "env_info",           // allowlisted, instance-global, no args
    pinned: {},
    map: {}
  },
  response: { fields: ["publicUrl", "version"] },
  availableToAgents: ["support-bot"]
}})
```

Dry-run preview returns `{ kind, target, target_allowlisted,
resolved_args, dropped_input_fields, response_fields }` -- check
`resolved_args` is exactly the call you meant and `target_allowlisted`
is true before the live test.

**Note on calendar/gws:** Google Workspace is a CLI (driven via `exec`),
NOT a registered platform tool, so it cannot be an alias target today --
a calendar freebusy tool is still an `http` tool (or waits on the
forthcoming `exec` kind). Don't invent a `calendar_*` target; it isn't
one.

# When alias is wrong

- The capability is a genuinely external API with no platform tool →
  `http` kind (`tool-author-http`).
- You need multi-step logic, aggregation, or conditionals → that is not
  a dynamic tool; talk to the operator about a flow or a future script
  kind. Do NOT chain aliases to fake it.
