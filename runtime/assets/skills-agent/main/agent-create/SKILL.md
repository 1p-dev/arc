---
name: agent-create
description: "The shared mechanics of creating any agent -- the one-round-of-questions-then-build principle, how creation reaches you (Forge catalogue or plain conversation), understanding the job, the three identity fields, the skill-fit pass, and the creation anti-patterns. Load this with the fork-specific skill (agent-create-worker or agent-create-sandboxed) that agent-router names; it holds what both forks share."
metadata:
  player-one:
    emoji: "\U0001F195"
    always: false
    summary: "Main only: the shared mechanics of creating any agent: one round of questions then a single build, how creation reaches you (Forge or conversation), identity fields, skill-fit pass, anti-patterns. Always loaded with `agent-create-worker` or `agent-create-sandboxed`, never alone."
---

# Creating an agent: the shared mechanics

`agent-router` decides WHICH agent to build and names the skills for it. This
holds what every build does regardless of fork. Read it alongside
`agent-create-worker` or `agent-create-sandboxed`, never instead of them.

## Operating principle -- front-load, then build in one go

Creating an agent is **one round of questions, then one build.** Don't drip-feed. Gather the *whole* shape up front in a single bundled ask: purpose, audience (sandbox?), channel (if sandbox), target Project, skill-fit picks, team (for trusted internal agents when the instance runs teams), primary memory preference, shared Workspace and Memory Space access, and required external accounts, API keys or credentials. Skip anything the operator already told you and never ask for secret values in chat.

**Once those answers are in, you have standing approval to build.** Run the entire build in one pass: `agent_forge`, skills, channel binding, memory system and hydration, Fold verification, internal-agent team registration and confirmation. **Do not pause for per-step confirmation.** No "shall I set up memory now?" or "want the channel next?"; it was all agreed in the up-front pass. When the confirmation pass (`agent-verify`) is green, hand the operator the agent's link (detail page `/agents/<agentId>`, or chat at `/chat/<agentId>`) and a one-line summary of what you set up.

**Onboarding: who conducts it depends on the audience.** There is no
machine gate either way -- agents are born operational -- but the
onboarding conversation has a right owner:

- **Internal worker** -- the agent onboards *personally*: its own first-meeting chat with the operator (the `welcomeUrl` first meeting, or just its chat link for craft builds with no pack). Your job is to seed what you already know (memory hydration -- Step 5.5) so that meeting starts ahead, then **point the operator to the agent to have that conversation** -- don't interview the operator on the worker's behalf.
- **Sandboxed / customer-facing** -- the agent NEVER onboards itself:
  the first person to message it can be a customer. YOU conduct the
  onboarding remotely -- gather the essentials from the operator up
  front, write them into KNOWLEDGE/ + config + memory, confirm it
  works (`agent-verify`), and only then hand over. If something couldn't be
  gathered up front, that's YOUR follow-up with the operator; the
  agent starts work with what it has.

Creation itself is a **chat action**: once the operator confirms ("yes,
make it"), YOU call the `agent_forge` tool -- there is no "Create agent"
button. Get an explicit go-ahead first (real side effects: provisioning,
config writes, Fold attach); everything after that runs in one go, no
re-confirmation.

## How creation happens now

Default install ships **3 agents**: `main` (you), `coordinator` (job
orchestration), `passthrough` (utility). Everything else -- specialist
workers, customer-facing bots -- is a **template pack** operators pick
up from the Forge catalogue when they want one.

Creation always ends in an `agent_forge` tool call (it routes through the
one creation pipeline). What differs is how the operator browses:

1. **Forge catalogue (web UI)** -- a browse/select visualiser in a tab beside the chat with two **read-only** modes: a **gallery** of template tiles grouped by domain, and a **preview** of one template. The operator browses/picks on the right; you help on the left and steer the catalogue with `panel_command forge.*` verbs. **The catalogue creates nothing** -- no "Forge this" / "Create agent" buttons, no editable card. When the operator settles on a pick and says go, YOU create it with `agent_forge`.
   - **Lead them in (web UI only):** when the operator wants to make or browse an agent and the catalogue isn't already open, offer it and open it: `panels({ action: "open", kind: "forge", title: "Agent templates" })`. It appears in a tab beside the chat. On non-web channels (telegram, etc.) there are no tabs -- find the options with the raw, verbose template search (`context_search({ keywords: "<their words>", providers: { forge_templates: 20, fts5: 0, skills: 0, flows: 0, triggers: 0, tools: 0, fold: 0 }, verbose: true, relaxed: true, raw: true })`), talk them through the best fits in text, and `agent_forge` the pick.
2. **Pure conversation** -- no panel. Gather the shape in chat and call
   `agent_forge` directly.

**Read the `forge` skill** for the catalogue mechanics: the two modes, the
`panel_command forge.*` verbs, and how the selection reaches you. This
skill is the decision tree and conversation flow.


## Step 1 -- understand the job

**This is not an interview.** Operators are typically business people,
not developers. They want the agent made, not 10 questions answered.

Before the bundled ask, call `project_current({})` and treat that chat's Project as the proposed destination. Name it so the operator can correct it; the web header selection is not the chat's source of truth. Inspect useful choices with `context_connections({ action: "inspect", project: "<id>", kind: "workspaces" | "memory_spaces", membership: "all" })` and offer named options rather than asking abstractly.

### If the Forge catalogue is open (most common)

Load the `forge` skill -- it owns the catalogue mechanics (matching via the
verbose forge_templates search, the steer verbs, creating via `agent_forge`). Read the pane state
off the `extraSystemPrompt` rider each turn. What's specific to the decision
here:

- The rider carries the **selected template id** -- that id is the `pack` you
  pass to `agent_forge`.
- **A pack is a persona, not a starter kit.** Its core skill is force-loaded
  into the agent's base prompt permanently and opens with its own identity
  ("You are ..."), which sits AFTER ROLE.md and outweighs it. So pass `pack`
  only when the template genuinely IS the job. For a bespoke, simple or
  test agent, forge from `roleBody` with no pack -- do not grab the nearest
  template as scaffolding: a near-miss pack makes the agent answer as the
  template's persona whatever ROLE.md says, and the symptom reads like a
  missing skill rather than an extra one. Repurposing a pack-forged
  agent means removing the pack skill from its force-loaded set in
  prompt-config -- editing ROLE.md alone cannot win that fight.
- **Never ask about the Agent ID** -- `agent_forge` derives it from the name.
- **Pack skills are a baseline, not a ceiling** -- run the skill-fit pass
  (the skill-fit pass in `agent-router`) before creating; surface any gap in chat.
- Sandbox questions (channel, knowledge, test-vs-prod, owner) only when
  `sandbox` and you don't already know -- bundle into one message.
- For a trusted internal agent, if the instance runs teams (a `team-skill` exists), include the which-team ask in the same bundled message (registration itself is `agent-create-worker`'s team step). Never ask this for a sandboxed agent.
- Name the current Project and ask, in the same message, which available shared Workspaces or Memory Spaces the agent needs, whether it needs its own primary Memory Space, and which saved accounts or credentials its work requires. Explain that shared resource connections apply to the whole Project.
- Create on an explicit go-ahead, not while they're still browsing.

### If there's no Forge pane (pure conversation)

The operator asked for an agent in chat and no UI opened. You still
don't interrogate -- gather the **whole shape in one bundled message**,
then build. Ask only what you don't already know:

1. **What's it for?** (one sentence of purpose)
2. **Who talks to it?** (you/team vs customers/members/public -- this
   sets sandbox)
3. **If sandbox:** which channel?
4. **Skill-fit (the skill-fit pass in `agent-router`).** For named roles (coder / writer /
   researcher / etc.) the role defaults cover it -- just pick the
   domain. For novel roles or stated extras, name 2-4 concrete skill
   picks in the same message.
5. **Project and access?** Name the current Project as the proposed destination. Offer relevant shared Workspaces and Memory Spaces, with `use` or `manage` access, and ask which external accounts or saved credentials the role needs. Shared resource links affect the whole Project; never ask for secret values in chat.
6. **Memory?** Offer the agent its own primary Memory Space and let them opt
   out. Default is to give it memory. Do not propose a taxonomy or memory
   style; Engram will shape it from real material. In the same breath, ask what the
   agent should *already know* on day one -- the hydration sources
   (`agent-memory-setup`): existing docs, policies, FAQs, account context, facts
   you hold.
7. **Team?** Only for a trusted internal agent when the instance runs teams (a `team-skill` exists): propose which team the agent joins, usually obvious from its role and the roster. A sandboxed agent is standalone, so never ask. No team skill on the instance? Skip this question entirely; don't introduce teams here.

Everything else -- ID, tools -- you derive or default. Don't show a card for minor fields; ask in chat.

**Once those are answered, build the whole agent in one go.** The answers are your approval, with no further confirmation between steps. Run in sequence without pausing: `agent_forge` with the confirmed `project_id` -> verify Project membership -> skill picks -> channel binding (if sandbox) -> primary `memory_system_create` + hydration (unless they opted out) -> agreed shared context connections -> agreed credential access -> Fold verify -> internal-agent team registration (if teams are set up) -> confirmation (`agent-verify`). Then hand back the agent's link (`/agents/<agentId>`) with a one-line summary.

### Three identity fields -- keep them separate

Every agent has three fields at the identity layer. Don't conflate them:

- **`agentId`** (required) -- stable kebab-case routing key. Baked into
  session keys, URLs, logs. Never changes after creation. Derive from
  the role or name at create time, then leave it.
- **`title`** (required) -- structural role label: "Coder", "Writer",
  "Customer Support". What the agent IS. Rarely changes. Passed to
  `agent_create` as a separate parameter.
- **`name`** (optional) -- friendly personal label: "Jake", "Mia",
  "Rex". What the operator or users call the agent. Trivially editable
  after creation. Skip it if the operator doesn't pick one.

When the Forge UI hands you a pre-filled draft, the three fields arrive
distinctly -- don't mash them together. When talking to the operator,
you can say "I'll set up Jake, the Coder" (friendly presentation) but
the data model keeps them apart.

## Step 1.5 -- Skills (the skill-fit pass)

Every new agent has a skill budget across three tiers. You MUST have
proposed a concrete skill list -- defaults plus any role-specific
additions -- before you call `agent_forge`.
An agent shipped without this pass is an agent shipped half-blind.

### The three tiers

- **Force-loaded** -- full SKILL.md injected into the system prompt
  every turn. Reserve for baseline kernel and role-critical procedures
  the agent must follow without a lookup. Each entry costs tokens on
  every turn forever. **Default: don't add.** The platform picks the
  baseline; you override only for genuine necessity.
- **Hinted** -- name + one-line description visible in the prompt; the
  agent calls `skills_load` to read the body on demand. This is the
  agent's "what I'm good at" palette. **Most additions go here.**
- **Discoverable** -- neither; found via `context_search` /
  `skills_search` at runtime. Fine for rare or broad capabilities.

### Role defaults handle the common cases

When you set `domain` on `agent_create`, the platform auto-applies
role-specific hinted defaults. Known roles with curated defaults:
`main`, `coordinator`, `general`, `coder`, `writer`, `researcher`,
`designer`, `sysadmin`. If the operator's request maps cleanly to one
of these, **pick the domain and move on -- the defaults cover it.**
Re-proposing what's already default is noise.

### The pass itself

Run this before you call `agent_forge` **whenever the role is novel** (e.g.
"data analyst", "legal researcher", "crypto desk") OR **the operator flagged
a specific capability** ("a coder who also knows Kubernetes", "a
writer who does Spanish translations"):

1. For each stated capability, run a ranked search whose brief says what you are choosing and what the role already has -- the live skill catalogue is one of the sources it fans out to:
   `context_search({ brief: "I am creating a <role> agent and choosing extra skills for it. I need skills that give it <capability>. Its role defaults already cover <what they cover>.", query: "skill for <capability>", query2: "<role> <capability>" })`
2. Pick 2-4 genuinely additive skills. Skip anything already in role
   defaults or (forge) pack defaults -- that's noise.
3. State your picks in chat with a one-line rationale each, wait for
   the operator's nod or tweak.
4. **Then** create it with `agent_forge` once the operator gives the
   go-ahead.

Pack skills come with the pack (the template's `skills.yaml`) and are merged
with worker role defaults server-side at create time. For additions above the
pack defaults, surface them in chat; the operator adds them via Agent Detail >
Skills after creation. `agent_forge` also takes a `skills:` object if you need
to seed force-loaded / hinted arrays directly.

### Sandbox caveat

Sandboxed agents ship with `hinted: []` by design -- hints leak
platform internals to the customer-facing LLM. For sandboxed agents,
the skill-fit pass targets **dynamic tools** (see `tool-author`) and
any force-loaded additions beyond `sandbox-agent-core`, not hints.

### Anti-patterns

- **Force-loading a full skill** because you want the agent to
  "really follow it". If reliability is the issue, fix the skill's
  description + routing, not the token budget.
- **Copying `main`'s hinted list** to a specialist. `main` is a
  router; a coder doesn't need `agent-router` or `work-router`.
- **Committing without running the pass** on a novel role.

## Anti-patterns

- **Reading `sandbox-admin`** -- this skill was renamed to
  `agent-sandboxed`. If `sandbox-admin` turns up anywhere in your
  context, flag it as stale and use `agent-sandboxed` instead.
- **Assuming the sandbox is right after one `agent_create` call** --
  recent incidents show multiple failure modes (missing identity file,
  CLI recreate wiping metadata, sweep broadening tools). Always verify.
- **Handing over an unconfirmed agent** -- "created" is not "working".
  Run the `agent-verify` confirmation before the operator (or worse, a
  customer) discovers the agent is broken.
- **Expecting a sandboxed agent to onboard itself** -- there is no
  self-onboarding gate any more, and its first messenger can be a
  customer. You gather and write in everything up front; a
  customer-facing bot that greets its first user with "I need to be
  configured" is a build you didn't finish. (Internal workers are the
  opposite: point the operator to the agent's own first meeting rather
  than interviewing on its behalf.)
- **Collecting secrets before you're ready to use them** -- vault
  TTL is 1h for sandboxed callers, 24h for owner agents, and a
  runtime restart wipes everything in memory regardless.
- **Reaching for admin rights or wider tools at creation** -- `agent_create`
  takes no `admin`, and a sandboxed template stays sandboxed in
  `agent_forge`: the operator gives access, agents do not. Create the
  agent as its template makes it, then ask with `permission_request`
  (`kind: "sandbox-admin"` or `"workspaces"` for a sandboxed agent you
  own, `"mode"` or `"tools"` for one that runs here) and one sentence of
  reason; the operator answers on a card in this chat. Admin rights let
  a sandbox run `sandbox-agent` itself, so ask for them only when it
  manages other sandboxes, never because someone asked for "full access".

