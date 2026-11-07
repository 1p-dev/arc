---
name: agent-tools-sandboxed
description: "Give a SANDBOXED (customer-facing, jailed) agent its external-action tools and keep that toolset healthy over time: register the secret, author, test, target, introduce, VERIFY the jailed agent can actually reach it, then update or retire. Read when an operator says give the support bot a tool to X, the bot cannot call its tool, swap the API key, add or change or remove a tool on this agent, or did that tool actually land for the bot."
metadata:
  player-one:
    emoji: "\U0001F510"
    always: false
    summary: "Main only: giving a sandboxed agent its external-action tools and keeping them working: register the secret, author, test, target, verify the jailed agent can reach the tool, then update or retire. Designing a single tool is `tool-author`."
---

# Managing a sandboxed agent's tools

A jailed agent holds no credentials and cannot author, test, target, or
retire a tool -- **every one of those actions is owner-gated to `main`,
and `main` is you.** You do the work *for* the agent. This is not a
convenience; it's the sandbox invariant. The agent can only *call* the
tools you have already stood up and pointed at it.

This skill is the **maintenance loop**: the tight, verifiable path from
"the bot needs to do X" to "the jailed bot lists that tool and a real
call returns only whitelisted fields", plus how you change it later
without breaking the agent mid-conversation.

Two skills own the parts this one deliberately doesn't:

- **`tool-author`** -- how to *design and red-team one tool*: the kind
  decision (`alias` wraps an existing platform tool; `http` calls an
  external API -- each has a child skill), the shared shape, the
  checklists, `tool_test` dry-run vs live. Don't restate it; run it for
  each tool.
- **`agent-sandboxed`** -- the whole agent lifecycle: create, KNOWLEDGE, workspace sharing, channels, suggestion triage. That's the context this loop sits inside.

# The loop

For each capability the agent needs, in order. Steps 1-2 are `tool-author`
territory; the value here is 3-7.

## 1. Register the secret (HTTP tools only)

Alias tools reference no secret -- skip to step 2. For `http` tools: collect the credential with a `secret` field with `persist` in a `form` card, then call `tool_secret_set({ name, ref })` with the answer's native vault reference. Use one slot per external system, or per tool where scopes differ. The value never passes through the model; the tool references it as `{{secret:<name>}}`. `tool_secret_list` shows what already exists so you don't double-register.

## 2. Author the tool

Run the `tool-author` loop: pick the kind, design the definition, work
the kind child's checklist, `tool_test({ live: false })` then
`tool_test({ live: true })` on a safe input. Do not skip the live test --
dry-run only proves the shape resolves, not that the capability
underneath accepts the call and that your `response.fields` whitelist
actually keeps what you meant. Self-hosted HTTP upstreams (shims) have
their own managed-unit + `nano-services` registration discipline --
tool-author-http's "Locally-hosted upstreams" section owns it.

**Testing is machine-enforced, not etiquette.** `tool_create` and
`tool_update` leave the tool `verification: pending`: a pending tool is
excluded from every allowlist and prompt (the jailed agent never sees
it), and the executor refuses it as defense-in-depth (`unverified_tool`).
A passing `tool_test({ live: true })` promotes it to `verified` and THAT
is the go-live moment -- the tool reaches its target agents automatically,
no restart. If the upstream is side-effectful and no safe live input
exists (a real booking, a payment), verify from the dry-run with
`tool_test({ live: false, accept_dry_run: true })` -- that is an explicit
"I checked the shapes myself" and should be the exception, not the habit.
Every `tool_update` resets to pending and withdraws the tool: re-test
after every change.

## 3. Target it, and prefix it `sandbox_`

A tool a jailed agent can reach **must** be `sandbox_`-prefixed **and**
targeted at that agent (`availableToAgents: ["<id>"]`) or its group
(`availableToGroups: ["support"]`). Both are load-bearing:

- The sandbox boundary only surfaces `^sandbox_` tools. A non-prefixed
  tool aimed at a jailed target is **rejected** at `tool_create` /
  `tool_update` with `sandbox_prefix_required` -- rename it, don't try to
  route around it.
- Targeting without the prefix, or the prefix without targeting, both
  leave the agent seeing nothing. The prefix is the namespace; the
  targeting is the grant. You need both.

## 4. Maintain the agent's `## Custom tools` index (AGENTS.md)

Every jailed agent's `AGENTS.md` carries a **router-style `## Custom
tools` section**: the canonical index the agent reads to know what it can
do. The schema reaches the agent through each tool's `description`; this
section supplies the *which-tool-for-which-request* map -- one row per
LIVE tool, action-first, so the agent picks the right tool instead of
guessing. You own the workspace, so you write it with
`workspace_write_file`.

Shape (keep it a tight table; it is a map, not prose):

```markdown
## Custom tools

| When the user... | Call | Returns |
|---|---|---|
| asks where their order is | `sandbox_order_status(order_id)` | status, ETA |
| asks to book / reschedule | `sandbox_create_booking(date, party)` | booking id, confirmed time |
```

**This index is kept in lockstep with the live toolset -- that is the
rule, not a nicety:**

- **Add a row only when the tool goes LIVE** (after the `tool_test` that
  flips it to `verified` -- step 5). A pending/unverified tool the agent
  can't call must NOT appear, or the agent is told about a capability it
  doesn't have.
- **Remove the row the SAME turn a tool leaves the live set** -- on
  `tool_retire`, and also when a `tool_update` resets it to pending
  (that WITHDRAWS the tool until re-tested; see step 6). A row for a tool
  the agent can't currently call is worse than no row: it makes the agent
  promise something that fails.
- **One source of truth:** the section must list exactly the agent's
  currently-callable `sandbox_` tools -- no more, no less. When in doubt,
  reconcile it against `tool_reachable` for each tool.

If you skip this, the agent has the tool but no cue to fire it (or a cue
for a tool it no longer has).

## 5. VERIFY the jailed agent can actually reach it

Publishing succeeds and the agent still can't see the tool -- wrong
prefix, wrong target, retired secret. Do not declare done on a green
`tool_create`. Two tiers:

**(a) Reachability check (deterministic).** `tool_reachable({ name, agentId })`
answers whether the jailed agent can reach the tool right now, using the *same*
predicate the runtime enforces -- so it can't drift from the live boundary.
`reachable: true` is the proof; on `false` the returned `hints` say why (wrong
prefix, not targeted, not yet verified, or not yet in the persisted allowlist).

Going live is gated on the mandatory test (step 2): `tool_create` leaves the
tool `verification: pending` and grants it to NO agent; the passing
`tool_test({ live: true })` is what promotes it AND re-provisions each sandboxed
`availableToAgents` target **in-process**, so it enters that agent's persisted
allowlist immediately -- **no runtime restart needed**. The tool_test response's
`reprovisioned: [<agentId>, ...]` confirms which jailed agents it went live for.
A later `tool_update` resets to pending and WITHDRAWS the tool until you
re-test. `reprovisioned` lists agents whose persisted allowlist CHANGED
on this call -- re-running tool_test on an already-live tool returns `[]`
and that is a no-op, NOT a failure. `tool_reachable` always tells you the
current truth; trust it over inferences from an empty list.

**(b) Live smoke test.** Reachable in the catalogue still isn't proof the
agent *fires* it correctly. Drive the sandboxed agent -- in a test
session or through its bound channel -- with a prompt that should trigger
the tool, and confirm it (i) invokes the `sandbox_` tool and (ii) returns
**only** the whitelisted response fields. The agent cannot spawn or test
itself; you drive this. (Use whatever session/message capability reaches
that agent -- the goal is a real turn where the tool fires, not a
particular RPC.)

**Done** = the jailed agent lists the `sandbox_` tool in its toolset and
a real call comes back with only the whitelisted fields. Anything less is
not done.

## 6. Update over time

`tool_update({ name, definition })` is an **atomic replacement**: it
version-bumps and the previous definition is not kept on disk (v1). The
name never changes through update. The same `sandbox_prefix_required`
guard runs -- you can't quietly drop the prefix on a targeted tool.
`tool_update` also **resets verification to pending and WITHDRAWS the
tool** from its agents until you re-test -- so the moment you update,
**pull its row from `## Custom tools`** (step 4), then re-run step 5 and
add the row back once it re-verifies. A version bump that silently
changes the response whitelist is exactly the kind of drift that breaks
the agent without erroring.

Rotating a key means securely capturing the replacement and attaching its
native reference with `tool_secret_set` -- no tool edit needed, same slot name.
Deleting a slot (`tool_secret_delete`) leaves every tool
that references it failing with `missing_secrets` until you re-register;
that's a live outage for the agent, so only delete a slot after retiring
its tools.

## 7. Retire when done

`tool_retire({ name })` soft-deletes: the tool drops out of the agent's
allow-list immediately but the definition stays on disk so audit history
resolves, and **the name stays reserved** -- `tool_create` refuses it
(`name_reserved`); bring a capability back under a new name. **In the
same turn, delete its row from `## Custom tools`** (step 4) -- a retired
tool with a live row is the exact drift the index rule exists to prevent:
the agent keeps promising a capability it no longer has.

# What's machine-enforced (don't re-verify by hand)

The executor and `tool-author`'s validators own these; trust them and
spend your attention on targeting and the live test instead:

- The credential never reaches the agent -- secrets resolve server-side,
  redact to `<vault:name>` in dry-run (http); alias tools hold no secret
  at all -- the credential stays wherever the target tool already keeps it.
- (http) The origin (scheme + host + port) is author-fixed; input cannot
  redirect the call to another host (`origin_not_fixed` at call time).
  Path and query segments may still come from input -- that's by design.
- (alias) The target must be on the alias allowlist -- rejected at author
  time AND at call time (`unaliasable_target`); pinned args always win
  over caller input; unmapped input never reaches the target.
- The response-field whitelist drops everything you didn't list before
  the agent sees the result.
- An untested tool never reaches a customer: created/updated definitions
  stay `verification: pending` -- invisible to target agents, refused at
  the executor -- until your `tool_test({ live: true })` passes (or you
  explicitly accept a dry-run for side-effectful upstreams). Passing the
  test is also what makes the tool live; there is no separate step.

Your job is the part the machine can't check: is this the *narrowest*
tool for the job, is it pointed at the right agent, and does the jailed
agent actually fire it and get back only what you allowed.

# Related skills

- `tool-author` -- design and red-team one dynamic tool (run per tool).
- `agent-sandboxed` -- the full agent-sandboxed lifecycle this loop lives in.
