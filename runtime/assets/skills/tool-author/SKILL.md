---
name: tool-author
description: "Design, validate and red-team a dynamic tool (alias or HTTP) before handing it to a sandboxed agent. Read before calling tool_create, tool_update or tool_test: it names the kind to use, the discipline both kinds share, and the child skill holding that kind's implementation specifics."
tier: core
tags: [tools, dynamic, author, alias, http, sandbox, custom, wrap, api]
metadata:
  player-one:
    emoji: "\U0001F6E0️"
    always: false
    summary: "Designing a custom (dynamic) tool for a sandboxed agent before calling `tool_create`, `tool_update` or `tool_test`, which are owner-gated to main: picking the kind (an `alias` that wraps an allowlisted platform tool, or `http` that calls an external REST API with a vault-held key), the `sandbox_` name prefix, a tight input schema, a response-field whitelist and red-teaming. The kind specifics are in `tool-author-alias` and `tool-author-http`. Standing the tool up on the agent and verifying it is `agent-tools-sandboxed`."
---

# Authoring dynamic tools

A **dynamic tool** is a capability you design for a sandboxed agent. It
wraps ONE action behind a strict input schema and a response-field
whitelist; the agent calls it natively and only ever sees the narrow
surface you authored. Everything sensitive -- credentials, upstream
targets, the wide capability underneath -- stays on your side of the
boundary.

**The tool is the boundary.** If the agent gets jailbroken, an attacker
can only invoke the actions and inputs you permitted. Design
accordingly.

# First decision: which kind?

Two impl kinds exist. Pick before you design; load the matching child
skill with `skills_load` for the impl specifics:

| The capability is... | Kind | Child skill |
|---|---|---|
| An allowlisted platform tool wrapped + narrowed (v1 targets: `env_info`, `list_flows`) | `alias` -- no HTTP, no shim, no secret; the target runs owner-side and its result is filtered | `tool-author-alias` |
| A real external API (third-party REST endpoint) | `http` -- fixed URL template + vault-referenced auth | `tool-author-http` |

**Prefer alias when the target is on the allowlist.** An HTTP shim built
on localhost to re-expose an existing platform capability is the
anti-pattern alias exists to delete: it duplicates credentials into a
process you now have to babysit. But the alias target allowlist is small
and fail-closed (it runs owner-side, so only instance-global read tools
qualify) -- if what you need isn't allowlisted, use `http`, or ask the
operator to widen the allowlist. `tool-author-alias` has the current
list and the admission bar.

(A `script` kind is reserved and not executable; there is no path to
arbitrary code in a tool definition.)

# Shared shape (both kinds)

```
tool_create({ definition: {
  name: "<snake_case>",              // globally unique, 3-64 chars
  label: "<human label>",            // optional, UI only
  description: "<when to call>",     // the LLM reads this

  input_schema: {
    type: "object",
    required: ["..."],
    properties: { /* per-field schema */ },
    additionalProperties: false      // default; keep it
  },

  impl: { kind: "alias" | "http", ... },   // see the kind child skill

  response: { fields: ["id", "nested.path.to.keep"] },

  availableToAgents: ["<agent-id>"],   // narrow targeting
  // OR
  availableToGroups: ["support"]       // broad targeting
}})
```

# Naming -- the `sandbox_` prefix

If any target agent or group is **sandboxed** (customer-facing / jailed),
the tool **name must start with `sandbox_`**. Jailed agents can only see and
call tools matching `^sandbox_`; a tool without the prefix is created but
never reaches the agent. `tool_create` / `tool_update` reject a non-prefixed
name when a target is sandboxed (`sandbox_prefix_required`).

Name the capability, keep the prefix: `sandbox_create_ticket`,
`sandbox_order_status`. The prefix is a namespace, not a grant -- a jailed
agent still only sees a `sandbox_` tool that is explicitly targeted to it.

# Kind-neutral discipline (every tool, every time)

## Declare the smallest useful response-field whitelist

`response.fields` is an allow-list. Everything outside the list is
dropped before the sandboxed agent sees it. The capability underneath
might echo auth material, leak PII, include debug payloads, or return
an entire database row -- none of it reaches the agent unless you listed
the exact path.

Dot notation: `id`, `subject`, `requester.email`. Array-index form
(`items.0.id`) works. When in doubt, list fewer fields.

## Tighten the input schema

Minimum bar for every field:

- `type` declared
- `required` list populated for fields the tool can't function without
- Strings: `pattern`, `enum`, `minLength`, `maxLength` where realistic
- Numbers: `minimum`, `maximum`
- Arrays: `maxItems`
- `additionalProperties: false` on the object

```
email:     { type: "string", format: "email", maxLength: 254 }
order_id:  { type: "string", pattern: "^ORD-\\d{6,10}$" }
priority:  { type: "string", enum: ["low", "normal", "high"] }
page_size: { type: "integer", minimum: 1, maximum: 100 }
```

Loose schemas let users feed weird data through the tool. Whatever sits
underneath then becomes a fuzz target.

## Specific descriptions, specific triggers

A tool whose description says "call this whenever you want to X" is a
broad permission. Write *specific triggers*: "Call this when the user
asks about a specific order. Order ids look like `ACME-123456`."

## Red-team before saving

- **Privilege elevation?** Does the capability underneath carry more
  rights than this agent should get indirectly? (Scope the secret /
  pin the target's arguments so it can't.)
- **Response leak?** If the underlying call errors or echoes sensitive
  material, does your `response.fields` keep it invisible?
- **Amplification?** Can one call trigger many expensive downstream
  operations? (Timeouts always; rate concerns via the per-tool
  invocation audit.)
- Kind-specific attacks (origin redirect, header injection, pinned-arg
  bypass) are in the kind child's checklist -- run that too.

# Workflow

1. **Describe** the capability in one sentence. If you can't, the tool
   is too broad.
2. **Pick the kind** (table above) and load its child skill.
3. **Design** the input shape. Start narrow; widen only if you can
   explain why. Work the kind child's checklist.
4. **Create** via `tool_create({ definition })`. The tool registers but
   is **NOT live**: it stays `verification: pending` -- invisible and
   unusable to its target agents -- until a test passes. (tool_test
   reads the stored definition, so create comes before test.)
5. **Dry-run preview**: `tool_test({ name, input: {...}, live: false })`
   -- shows exactly what would run (resolved request for http, resolved
   target args for alias). Verify it is what you meant.
6. **Live test (MANDATORY)**: `tool_test({ name, input: {...}, live: true })`
   with a safe input. A passing live test promotes the tool to
   `verified` and makes it live for its targets automatically -- this is
   the go-live moment. JSON shapes and parameter names are exactly what
   this step catches; there is no path to a working tool that skips it.
   Only when the action is side-effectful and NO safe live input
   exists, verify explicitly from the preview with
   `tool_test({ name, input, live: false, accept_dry_run: true })`.
   Any later `tool_update` resets to pending and withdraws the tool --
   re-test after every change.
7. **Index it** in the target agent's `AGENTS.md` under `## Custom tools`
   -- a router-style table (when-the-user / call / returns) that the agent
   reads to know what it can do. Add the row only once the tool is LIVE
   (verified), and remove it the moment the tool is retired or an update
   withdraws it. `agent-tools-sandboxed` owns this index and its
   keep-in-lockstep rule; it is main's skill, since only main can stand a
   tool up for a jailed agent.
8. **Retire** if no longer needed: `tool_retire({ name })`. Retired
   tool names stay reserved so audit history keeps resolving; pull its
   row from `## Custom tools` in the same turn.

# When in doubt

If a tool feels complex, broad, or hard to red-team, it probably is.
Break it into smaller tools with narrower input schemas. Two tools that
each do one thing precisely are safer than one tool that does ten
things conditionally.
