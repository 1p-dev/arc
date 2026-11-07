---
name: agent-create-worker
description: "Build path for a trusted INTERNAL agent -- worker or coordinator -- after agent-router picked that fork. Covers the build-method choice (pack, pack plus synthesised niche skills, roleBody, or a full synthesised PEK pack), channels, external-system tools and the credential boundary, project and access, Fold indexing, and team registration. Load from agent-router."
metadata:
  player-one:
    emoji: "\U0001F477"
    always: false
    summary: "Main only: the build path for a trusted internal agent (worker or coordinator) once `agent-router` has chosen that fork: `agent_forge` from a pack or roleBody, channels, tools and credentials, project access, Fold indexing, team registration. Customer-facing agents are `agent-create-sandboxed`."
---

# Build a trusted internal agent (worker or coordinator)

Internal workers get the full trust of the platform: coding profile,
shell access, vault, agent spawning, all plugin tools.

**Forge the worker with `agent_forge` -- never `agent_create` raw.**
`agent_forge` routes through the one creation pipeline, so the agent comes out
fully configured: a real ROLE.md, the pack's skills installed + force-loaded,
prompt-config, tags and avatar. Raw `agent_create` skips that layering and
leaves a generic job-worker shell.

Pick the build method. "Fits" means the template IS the job -- a pack's core
skill is a force-loaded persona that outweighs ROLE.md, so a near-miss pack
locks the agent into the wrong identity (see the catalogue rules in Step 1):

- **A PEK pack fits** (the gallery selection, or one found via the verbose
  forge_templates search -- see the `forge` skill) -- forge from it. The pack
  supplies the role + skills + avatar; you usually only add a friendly `name`:
  ```
  agent_forge({ pack: "<pack-id>", name: "Rex" })
  ```

- **A pack fits the craft, but the operator has a specific niche it doesn't cover**
  (a jurisdiction, a regulated sub-domain, a specialised method -- e.g. a redlining pack
  when the operator works under Maltese/EU law) -- forge from the pack, then **synthesise a
  branch PEK for the gap.** Run `synthesise-peks` once for a single branch
  (`parent: <craft>-core`, real research + real sources), security-scan it, install it into
  the agent's `<workspace>/skills/`, and add its row to the core's routing table so it loads
  on the relevant work. Same hybrid instinct as below, scoped to one branch rather than a
  whole re-synthesis. **Do NOT paper a substantive domain gap over with a hand-written
  `KNOWLEDGE/` file written from your own recall** -- a paraphrase of law / regulation /
  craft you don't reliably hold *looks* like coverage while filling nothing, the one failure
  mode a specialist agent can't afford. `KNOWLEDGE/` and `welcome-pek` are for
  standing operator context (their business, accounts, preferences) and facts you genuinely
  hold -- not a stand-in for researched craft. Surface the gap in the up-front "any specifics
  for your context?" pass and plan the branch into the same build; don't discover it later.

- **No pack fits, but the craft is simple** (it resolves to shared skills like
  `job-worker-<domain>`) -- hand-write a short role:
  ```
  agent_forge({
    name: "Rex",
    title: "DevOps",
    domain: "sysadmin",
    description: "Server administration, deployments, DNS, CI/CD.",
    roleBody: "# Role\n...\n# Principles\n...",
  })
  ```

- **No pack fits and the craft needs real depth** -- synthesise a PEK pack with
  `synthesise-peks` (web research + skill downloads + distillation -> a pack dir),
  then forge from it:
  ```
  agent_forge({ synthesisedDir: "<pack-dir>", name: "Rex" })
  ```
  It fills the role + skills from the synthesised pack just like a catalogue pack.
  Those skills are UNTRUSTED, so the forge runs a fail-closed security scan first;
  on `pack_verify_failed`, fix the flagged skill(s) and retry. (`synthesise-peks`
  also scans interactively -- this gate is the unbypassable backstop.)

- **Combine or extend existing packs ("hybrid")** -- there's no separate merge:
  pass the pack(s) to `synthesise-peks` as inputs (the operator names "build on /
  combine pack X [+ Y]"). It reads them as already-distilled seed material,
  reconciles them with any new research **by judgment** into ONE coherent pack,
  and you forge the result via `synthesisedDir` exactly as above.

**Give a hand-built or synthesised agent an avatar.** A `pack` forge inherits the
pack's own avatar, but a CRAFT (`roleBody`) or `synthesisedDir` build starts with
none. After `agent_forge` returns its `agentId`, **load the `avatar-pool` skill** and
follow it: browse the spare pool (show the operator previews by embedding each
result's `imageUrl` in chat -- never inline image bytes), choose a fitting avatar,
`avatar_set` it, and match the persona's name to the avatar's gender. Skip only if
the operator supplied their own image.

**Who the owner is** needs no seeding: every non-sandboxed agent is given the notes on the operator's contact card from its first turn. If you know something lasting about the owner that is not in them yet, add it with `operator_notes`.

**Seed example prompts.** Pass `examplePrompts` -- 5-10 short, first-person chat
starters a user would actually type to THIS agent (e.g. "Draft a launch email for
the new pricing"), spread across what it does. The forge writes them to the agent's
`example-prompts.md` so the chat home shows its own starters instead of the platform
default. A `pack` / `synthesisedDir` that ships its own `example-prompts.md` already
covers this -- only pass `examplePrompts` when you craft a role by hand (no pack), or
to override the pack's set.

`agent_forge` returns `{ created, agentId, chatUrl, agentUrl, ... }` and the agent
is live immediately -- no restart. **Relay the returned `chatUrl` / `agentUrl` for
links -- do NOT hand-write chat URLs.** A new chat is `/chat/<agentId>` (a single
path segment); `/chat/agent/<id>` is wrong and dead-ends.

**First meeting.** If the response also carries `welcomeUrl`, the pack ships a first-meeting onboarding chat (the agent reads its `welcome-pek.md` + the notes about the operator and asks the operator for the preferences it needs). Relay that link instead of the plain chat link, with copy like *"meet your new agent, it has some questions for you"* -> `welcomeUrl`. It is the agent's choice to open it -- never auto-send on the operator's behalf. The agent is usable right away; the meeting just makes it fit better.

**Before forging**, if the role is novel or the operator flagged specific capabilities, run the skill-fit pass in `agent-router` and surface your picks in chat first. Read `job-worker-<domain>` when `skills_search` finds one for the domain, otherwise `job-worker`, to understand what the worker does; if no domain fits, default to `general`, which gets `job-worker`.

Workers are trusted -- don't wrap them in sandbox ceremony. The sandbox overhead
is not free (dedicated uid, SSH key, proxied file access), and putting a worker
in a sandbox cripples its ability to do its actual job.

## Coordinator (rare)

The platform already ships `coordinator`. Creating a second
coordinator is almost always the wrong call. Clarify with the operator
whether they actually want:

- A **new tag / category** on the existing coordinator (add `agent_tags`)
- A **dedicated worker** with orchestration duties (still a worker)
- A **standalone sandboxed specialist** for the customer-facing part, with any orchestration kept in a trusted internal worker or the existing coordinator

If you still need a new coordinator, `agent_create` with `skills: ["skill-catalogue"]` and manually set `tools.profile: "messaging"`. `agent_create` refuses a skill name that does not exist (`unresolved_skills`), so take names from `skills_search`. Surface uncertainty to the operator before committing.

## Channels (if the agent receives messages from users)

Any agent that needs to receive messages from an external source gets a
**channel binding**. This is almost always paired with agent creation
for sandboxed agents. Ask which channel, then read the matching skill:

- Telegram -> `telegram-connect`
- WhatsApp -> `whatsapp-connect`
- Email    -> `email-connect`
- Voice    -> handled automatically per agent voice config
- Web chat -> no channel setup; the agent is reachable at
  `/chat/<id>` on the platform UI

Channel setup usually exposes follow-up tool needs (send typing
indicator, forward attachment, look up sender in CRM, send templated
WhatsApp message outside 24h window). When one comes up, return to
Step 4.

## External-system tools (credential boundary)

If the agent needs to act on anything outside the platform (CRM, email
send, ticket create, payment, form submit, inventory lookup):

**Read the `tool-author` skill and design the tools BEFORE you finish
the creation flow.** The sandboxed agent never gets credentials
directly -- you design a narrow named tool per action, with vault-
referenced auth, strict input schema, and a response-field whitelist.

The tool IS the boundary. A jailbroken agent can only invoke the
actions you permitted, with the input shape you declared. A sloppy
tool (broad input, non-whitelisted response, hardcoded secret) lets
the sandbox leak anyway.

## Project and access

Always pass the confirmed Project from `project_current({})` explicitly as `project_id` in `agent_forge`; omission is not a substitute for confirmation. After creation, verify the new agent with `project_membership({ action: "list", entity_type: "agent", entity_id: "<agentId>" })`. If it is absent, add it with `project_membership` and inspect again before hand-off.

The agent's canonical Workspace and primary Memory Space follow its Project membership automatically. Do not create separate direct links for either. Existing Project resources become available to the new agent automatically.

**A sandboxed agent is the exception to "automatically", and you must check it.**
Project membership is how a jail would inherit the project's internal Memory
Spaces, so the resolver clamps jailed agents: they keep their own primary, named
grants and public-audience spaces, and get no project or global scope at all.
Confirm it rather than trusting it -- run `context_connections({ action:
"preview", project: "<id>", agentId: "<agentId>" })` after creation and read the
`automatic` list. It must contain nothing internal. If an internal Space appears
there, stop and report it: that is a platform regression, not something to fix
by unlinking the project. Connect only newly agreed shared Memory Spaces or standalone Workspaces through `context_connections({ action: "bulk_update", project: "<id>", membership_action: "ensure", ..., link_policy: "use" | "manage", connection_scope: "project" })`; separate calls when policies differ. Explain that these are Project-wide connections, not private grants to this one agent.

For an internal worker, load `vault-use`, find saved items with `oc_vault`, and grant only the confirmed least authority for this agent and Project. Use secure capture or an access request when a credential does not already exist; never request or paste a secret in chat. Sandboxed and passthrough agents cannot use Vault: turn each required external action into a narrow broker-backed tool through `tool-author` or `agent-tools-sandboxed`.

## Fold indexing

`agent_create` **automatically attaches Fold** to the agent's own
workspace when Fold is configured on the deploy (`FOLD_URL` env var
set). You don't have to call `fold.attach` yourself for the new
agent's main workspace. The indexing is asynchronous and may take
seconds to minutes for the initial scan.

**Verify, don't re-attach.** Call `fold.health` on the new workspace
to confirm the project was created and indexing has started. Read the
`fold-tools` skill (via the `fold-api` router) if you need to check status or troubleshoot.

**Shared workspaces are still your job.** If the agent will operate on
a workspace shared from elsewhere (a sandbox workspace grant, operator-
attached workspace, team workspace), that workspace needs Fold too:

- If Fold is already attached to the owning workspace, the agent
  searches the existing index -- no extra attach needed.
- If not, attach Fold to the shared workspace yourself via
  `fold.attach`, or ask the owning agent to do so. One project per
  source path; don't double-index.

**The auto-attach silently skips when:**

- Fold is not configured on this deployment (no `FOLD_URL`).
- The workspace registration step failed earlier in `agent_create`
  (reported in the tool output).

For **ephemeral agents** (one-shot, throwaway tasks) where Fold would
be wasted, there's no skip flag today -- it attaches regardless.
Acceptable trade-off: an unused index is cheap, a missing one when
the agent needs to search is expensive.

If `sandbox: true`, skip this step. Sandboxed agents are standalone: do not ask for a team, add them to a roster or write a Team block.

For a trusted internal agent, continue only when the instance runs teams (a `team-skill` exists and you asked which team in the up-front bundle). This is part of the one-go build, with no fresh confirmation: **load `team-management` and follow its two-level update rule**. Add the agent to the owning team skill's roster (smart prose, not an appended line), and write the membership block into the new agent's `AGENTS.md` (declaration and team-skill names only, no instructions).

No `team-skill` on the instance? Skip silently -- creating one is the
operator's call, via `team-management`, not a side effect of forging an
agent.

