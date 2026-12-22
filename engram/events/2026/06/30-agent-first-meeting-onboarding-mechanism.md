# Agent "first meeting" / onboarding mechanism — find a good design (2026-06-30)

**Status:** parked idea / work item for the Agent Forge v2 unification effort
(an internal plan).
Operator  request, 2026-06-30.

## The requirement

When a user creates an agent, they should have the **option to conduct a first
meeting / onboarding conversation** with it, immediately, in a chat. Some agents
are useless until they know the user: a *travel agent* needs the user's travel
preferences; a *sales coach* needs their product/ICP; etc. The flow the operator
described: forge the agent → **spin it up right away in a chat** → the agent runs
a structured first meeting to gather what it needs → that knowledge persists so
later sessions start configured.

This is the **4th journey-completion step** alongside the existing post-create
layering — i.e. another thing `createAgent` / the forge can optionally trigger.

## The primitive we already have (build on this, don't reinvent)

Sandboxed (customer-facing) agents already do a version of this:

- The forge writes an **`ONBOARDING.md`** into the new agent's workspace
  ([plugin/src/forge/apply-pack.ts](../../../../plugin/src/forge/apply-pack.ts) step 3;
  originally inline in `agent.forge.commit`). It is **always-loaded** in the
  prompt (via the gateway's `ALWAYS_LOADED_FILES`) when present, so the agent's
  first response says "I'm not configured yet — here's what I need" instead of
  trying to act.
- An **`onboarding_complete` tool** lets the agent delete `ONBOARDING.md` once
  setup is done, so the instruction disappears from future sessions. (Find the
  tool def; referenced from the create-agent / sandboxed-agent skills.)

So the always-loaded-file + self-clearing-tool pattern is proven. Today it's
**gated to `draft.sandbox`** and is about "you have no config," not a guided
**preference interview**.

## What's missing / the design questions (mechanism TBD)

1. **Generalise beyond sandbox.** Let any forged agent opt into an onboarding
   pass, not just customer-facing sandboxed ones. Probably a draft/AgentSpec
   field (e.g. `onboarding: { firstMeeting: true, prompts/script }`) the pack can
   ship, so a "travel-agent" PEK pack declares its first-meeting questions.
2. **Where the gathered knowledge lands.** KNOWLEDGE/ files? the agent's memory
   (engram-equivalent / `agent-memory` skill)? USER.md? Needs to be the place the
   agent reliably re-reads. Preferences = durable, per-user.
3. **Auto-open the chat.** UX/plumbing to drop the user straight into a session
   with the new agent post-commit (forge UI → open chat with `newAgentId`).
   Distinct from the current flow which returns to main.
4. **Script vs free-form.** A pack-authored question script (deterministic,
   good for travel prefs) vs the agent improvising from a `# First meeting`
   directive. Likely: a thin always-loaded `welcome-pek.md` (mirroring
   ONBOARDING.md) the pack ships, cleared by an `onboarding_complete`-style tool.
5. **Skill signposting.** The create-agent / forge skills should offer the first
   meeting as an explicit post-create option ("Want to meet <name> now to set it
   up?").

## How it fits the unification design

Feeds the in-flight `unify-agent-creation-design` brainstorm: onboarding is one
more **post-`createAgent` capability** that should hang off the same single
pipeline / `applyPackToAgent` seam, declared by the pack (PackProvider), so it
works identically whether the pack came from the bundled catalogue, the future
marketplace, or live synthesis. Fold the first-meeting requirement into that
synthesis. See [Agent Forge](../../../concepts/projects/agent-forge.md) and the forge-v2 plan.

## FINAL DESIGN (operator, 2026-06-30) — a NEW, SEPARATE mechanism

**HARD CONSTRAINT (operator):** do NOT modify or extend the existing `ONBOARDING.md`
system in any way — not `ALWAYS_LOADED_FILES`, not `onboarding_complete`, not
apply-pack step 3, not `onboardingSession.ts`'s main constant. This is a brand-new,
independent, simple mechanism that stands alone.

**The file:** a PEK pack may ship a simple file named **`welcome-pek.md`** (operator-named)
in the pack root. Content = what the new agent needs to learn from the operator + how
to open the conversation. It is NOT always-loaded — it is a normal workspace file the
agent reads on its first turn because the kickoff points it there.

**The mechanism:** after the agent is fully minted and finished, the create flow
detects `welcome-pek.md` in the pack and simply STARTS a conversation with the new
agent:
1. install the file into the new agent's workspace (a NEW, dedicated copy step in
   `createAgentFromSpec` — NOT the ONBOARDING.md step);
2. **SERVER-SEED the new agent's first turn** (the create flow dispatches the generic
   hidden-kickoff, so the agent has ALREADY opened before the operator clicks) on a
   direct `:aa:` chat; kickoff prompt: "read welcome-pek.md + your pre-fill file
   `<PREFILL>`; greet the operator and ask only what's still missing";
3. present the operator a **"meet your new agent, it has some questions for you …"**
   link to that chat (root-relative `/chat/agent/<new>/aa/welcome`, in-app `<Link>`).

**Reused primitives are GENERIC, NOT part of the ONBOARDING.md system:** hidden-kickoff
([ui/src/lib/hiddenKickoff.ts](../../../../ui/src/lib/hiddenKickoff.ts)) is "the reusable
primitive"; `:aa:` is the general direct-agent session lane (chat.ts:207); markdown
deep-links render generically (markdown.tsx). We add a NEW per-agent consumer and
touch NEITHER `onboardingSession.ts` NOR `ONBOARDING.md`/always-load.

**Pre-fill (operator: YES, in v1):** main writes what it already knows into a file in
the new agent's workspace BEFORE the chat, and the kickoff PROMPT references that file
ahead of time, so the agent walks in already knowing main's answers and asks only the
gaps. (Owner identity also lands in `USER.md` — see next section.)

**Posture (operator):** the new worker is **USABLE-BUT-ASKS** — it works/answers normally
while still raising its welcome-pek questions. NOT block-till-onboarded (that is the
sandbox ONBOARDING.md behaviour, which we are not touching).

## Worker agents should know the OWNER — seed USER.md at creation (operator, 2026-06-30)

GENERAL requirement (ALL new agents, not just welcome-pek ones): when main knows things
about the owner it should CONTRIBUTE to the new agent's `USER.md`, so every worker knows
who the owner is.

- `USER.md` is per-agent + seed-once + RUNTIME-write-protected (`AGENT_PROTECTED_PATHS`)
  — an agent can't tamper with it later. But the CREATE FLOW seeds it at bootstrap
  ([agent-workspace-bootstrap.ts](../../../../plugin/src/agent-workspace-bootstrap.ts),
  writeIfMissing) — that is where owner facts go in, server-side, NOT via the protected
  runtime tool path.
- Mechanism: main contributes owner facts (name, what to call them, pronouns, comm prefs,
  notes — from its own `USER.md` + memory) as DATA in the draft; the create flow writes
  them into `<new-agent>/USER.md` at creation. Doubles as pre-fill (agent reads USER.md
  -> already knows the owner -> asks less).

**Build (small + isolated):** (1) pack file `welcome-pek.md`; (2) create-flow detect +
dedicated install step (separate from ONBOARDING.md); (3) SERVER-SEED the `:aa:` first
turn via the generic hidden-kickoff, kickoff prompt references the pre-fill file; (4)
write the pre-fill file + seed `USER.md` with owner facts from the draft; (5) emit the
"meet your new agent…" link. Posture: usable-but-asks.
**Persistence (operator, resolved 2026-06-30):** after the welcome chat the agent SAVES
what it learned and CHOOSES the tier PER FACT — exactly what the existing `agent-memory`
write-router already does ([plugin/skills/agent-memory/SKILL.md](../../../../plugin/skills/agent-memory/SKILL.md);
write-router decision tree in an internal plan "save to a memory
system, edit a skill or AGENTS.md, or skip as noise"):
- **"absolutely important / every prompt from here on"** -> the agent's own **AGENTS.md**
  (force-loaded priming slot, loaded into the prompt EACH TURN —
  [plugin/workspace-templates/worker/AGENTS.md](../../../../plugin/workspace-templates/worker/AGENTS.md)).
  Reserved for always-on rules; keep LEAN. Only hard must-always-know facts (e.g. a
  meal-planner: "owner is vegetarian — never suggest meat").
- **"if it comes up later"** -> the agent's **memory system** (recalled via `context_search`
  when relevant).
- **"when I get to it"** -> memory system too, lower-priority / pointer.

So welcome-pek BUILDS NO persistence layer — the `welcome-pek.md` prompt just tells the new
agent to save its learnings, and the already-shipped `agent-memory` skill routes each fact
to the right tier. (Owner identity is already in `USER.md` from creation, above.)

**Where the tier-decision RULE lives (operator, 2026-06-30):** put the crisp
AGENTS.md-vs-memory choice in the UNIVERSAL force-loaded baseline so EVERY agent
(including main) follows it — `NANO_BASELINE` in
[plugin/src/prompt-config.ts](../../../../plugin/src/prompt-config.ts):238 (the save
skeleton already lives in the force-loaded `nano-loop`; the detailed write-router
stays in the HINTED `agent-memory`). NOT a worker-only skill — it applies to main too.
(There IS a worker-specific nano-skill — `nano-worker-responsibilities`, NANO_WORKER —
but it's the wrong home for an all-agents rule.)

**Guardrail (operator, 2026-06-30):** `AGENTS.md` is loaded EVERY turn — do NOT flood it.
The rule must be conservative on BOTH sides: (a) promote to `AGENTS.md` ONLY genuinely
always-relevant facts/rules — default to the memory system, `AGENTS.md` is the rare
exception; (b) on every `AGENTS.md` WRITE, trim anything stale or obsolete so it stays
lean + self-curating (never append-only). This matches the platform's existing intent —
`AGENTS.md` is a lean "operator rules / always-on" priming slot, not a dumping ground.

Requires a configured memory system per agent — see
[agent creation unification direction](30-agent-creation-unification-direction.md) "Memory systems first-class".
