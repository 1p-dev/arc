---
name: synthesise-peks
parent: skill-router
description: "Synthesise PEKs — Process Experience Knowledge distilled first-principles into skill files. Forge a single PEK, or a whole craft pack (a thin ROLE.md + a force-loaded <craft>-core router skill + its branch PEKs), by combining marketplace candidates (distilled, never copied), the operator's own experience, and researched practitioner wisdom. This is the generator the forge uses to build or upgrade an agent's skills. Activate when the operator says: make me a real skill/PEK for X, build a proper skill on X, synthesise a skill or a pack, generate or forge an agent's skills, research and build a skill about X, I want a good skill for X (not just whatever's on the marketplace). For importing an existing skill as-is use skill-marketplace; for co-designing one skill from scratch use skill-learning."
tier: deferred
tags: [skill, synthesise, pek, generate, forge, distil, research, first-principles, marketplace, author]
metadata:
  openclaw:
    emoji: "⚗️"
    always: false
disable-model-invocation: true
---

# Synthesise PEKs — forge skills worth having

A **PEK** (*Process Experience Knowledge*) is a skill file that distils the **process, experience, and knowledge** of a craft into first-principles form — the non-obvious wisdom a seasoned practitioner carries, never a tutorial the model already knows. Every skill we make is a PEK. This skill *forges* them: a single PEK, or a whole craft **pack** of them.

Combine three sources and distil all of them through `skill-first-principles`. Never ship a marketplace skill as-is — those are raw material, not the product. The output is *experience* (what's available, how to use it, the goal), never re-teach.

**Which sibling.** `skill-marketplace` imports a skill mostly unchanged. `skill-learning` co-designs one skill from scratch. **This** is the default when the operator wants *good* skills — or a whole agent's worth — and is happy for you to seed, research, and distil: `grab → distil → interview → research → synthesise`.

## A craft pack — the shape

For a craft (forging or upgrading an agent), the output is a **pack**:

- **ROLE.md — thin.** `# Role` (what it owns, 1–2 lines) · `# Principles` (3–5 terse bullets) · `# Character` (one line: analytical / creative / mechanical / warm / blunt / meticulous). The essence — **who** it is. No craft method.
- **`<craft>-core` — the force-loaded backbone, and the ROUTER.** It holds the craft's always-applies method (invariants, gates, order of work) **and** a routing table naming each branch and when to load it. It is the **only** skill in `skills.yaml` `forceLoaded`. The agent owns and refines it in its own workspace. Clean kebab slug ending in `-core`, **unique across the library** — never reuse another pack's core slug (e.g. `support-core` is taken; `healthcare-support` uses `patient-support-core`).
- **branch PEKs — children of the core.** Each carries `parent: <craft>-core` and goes deep on one sub-specialty (a *territory*). They are **not** in `skills.yaml` `hinted` and **not** in the prompt palette — **the core router controls discovery**; the agent loads a branch by name with `skills_load` when the work calls for it. Add as many as the craft genuinely has (an emerging sub-area — e.g. AI / answer-engine search — earns its own branch). Each defers the always-applies basics to the core.
- **`template.yaml` — the catalogue card, including `searchKeywords`.** The card (id/title/name/description-with-"Does NOT"/category/domain/emoji/strengths/capabilities/antiPatterns/tags) is what the template search scores and shows. Always include **`searchKeywords`: 8–14 lowercase operator-language aliases** — the words a non-technical operator would actually type that the card *doesn't already contain* ("vacation", "airfare", "trip planning" on a travel pack; task phrasings, deliverable nouns, colloquial role names). Never repeat tokens already in the id/title/domain/category, never generic filler ("help", "expert", "assistant"), never another craft's vocabulary. They're scored just below title weight, so one good alias makes the pack findable in a phrasing the description missed.
- **`welcome-pek.md` — optional, pack root, the first meeting.** If the agent needs *standing, operator-specific* context to be useful (the business, brand, accounts, customers, the principal, preferences) — most operator-serving crafts do — ship a short `welcome-pek.md`: a friendly first meeting that reads the pre-fill file + `USER.md`, greets the operator, asks **only what's still missing**, and works *usable-but-asks*. **Skip it** when context arrives fresh per task or from the repo (pure engineering, one-off investigation). ~16–26 lines, opens `# First meeting`; no memory mechanics — it just tells the agent to remember; the platform stores it.
- **`example-prompts.md` — recommended, pack root, the chat-home starters.** The rotating prompt suggestions shown under the chat input on a new chat. Ship **5–10** short starters written in the operator's voice — *what they'd actually type to this agent*, never questions about it — that show the craft's range (spread them across the core's territories, not five variations of one). **One prompt per blank-line-separated paragraph**; concrete and specific wins (`Watch Vienna→Lisbon fares and ping me under €120` beats `help me plan a trip`); a leading `#` heading line or `<!-- comment -->` is ignored by the parser, so a one-line title is fine. Without this file the agent falls back to the platform's generic defaults, so **every pack that faces a chat home should ship it**. The forge installs it into the agent's workspace exactly like `welcome-pek.md`.

So `skills.yaml` is just `forceLoaded: [<craft>-core]` — **no `hinted`**. The forge installs **every** skill body the pack ships, so the routed branches resolve from the agent's workspace even though they aren't hinted.

Run the process below once for the core and once per branch. For a single new PEK on an existing agent, run it once and stop — this is how you **extend a forged agent whose pack fits the craft but misses the operator's specific niche** (a jurisdiction, a regulated sub-domain): synthesise one branch (`parent: <craft>-core`) from real research, scan it, install it into the agent's `<workspace>/skills/`, and wire its row into the core's routing table. Reach for this rather than papering a substantive domain gap over with a hand-written `KNOWLEDGE/` paraphrase.

**Two modes.** *Pre-built* — synthesise packs ahead so operators get a clean quick-start library. *Live* — synthesise on the spot during a forge when no pack covers the need.

## Worker packs vs sandbox packs

By default a synthesised pack is for a **worker** — an internal, full-trust agent with shell, web, agent-spawning, global skills and memory systems. The whole process below assumes that.

A **sandbox pack** is for a jailed, customer-facing agent (see `agent-sandboxed`), and it is a genuinely different write. Decide up front which you're making; the tracks don't cross — the forge guard refuses to forge a worker pack as sandboxed. A sandbox pack must:

- **Tag `sandbox: true`** in `template.yaml` (plus `channel: <web|whatsapp|…>`, `owner: main`). That tag is authoritative — it's what routes the pack to the jailed track and badges it in the catalogue.
- **Write every skill for the jail floor, not a worker's toolbox.** A jailed agent has only: `read` (its workspace), `sandbox_search` (workspace search), `sandbox_search_get_file`, `sandbox_memory_search` (granted systems), `sandbox_skills_load` (own workspace skills), `suggestion_record` (write-only to the owner, and its ONLY durable write -- there is no `save_memory` in the jail), `summarise_file`, `user_prompt`, `operator_notify`, `onboarding_complete`, `todo`, `timer`, `oc_context_usage`, and owner-authored `sandbox_`-prefixed dynamic tools. The authoritative list is `SANDBOX_BUILTINS` in `plugin/src/agent-groups-access.ts`; check there rather than trusting this sentence, which is a copy and can drift. So the pack's skills must never tell the agent to run a command, fetch the web, `context_search`, load another skill, or spawn anything — those tools aren't there, and a skill that assumes them just fails in production.
- **Route external actions through `sandbox_` tools, by name.** Where a worker skill would say "call this API," a sandbox skill says "when the customer asks to X, call the `sandbox_x` tool" — the owner authors those tools (`agent-tools-sandboxed`, main only) and the skill just names the verb. Never bake a URL, key, or `{{secret}}` into a skill.
- **Bake in the refusal posture.** Out-of-scope or off-book requests are declined ("the form for that doesn't exist") rather than improvised. Keep the character customer-facing.

Everything else — the `<craft>-core` router + branch shape, the distil-don't-reteach bar, `example-prompts.md`, install into `<workspace>/skills/` — is the same. The lifecycle around the pack (create, share workspaces read-only, connect a channel, provision `sandbox_` tools) lives in `agent-sandboxed` + `agent-tools-sandboxed`; this skill only forges the skills.

## The process (order matters)

1. **Seed — grab a few candidates.** Load `skill-marketplace`; search SkillsMP / SkillHub / ClawHub for the subject; pull the 3–5 most relevant. **Do not install them.** They show what exists and occasionally hide a real specific. A web search for write-ups from real sources helps too.

   **Existing packs are your highest-value seed.** If the operator names one or more existing PEK packs — to *build on*, *extend*, or *combine* — read those packs first (their `<craft>-core` + branches + ROLE). They're already distilled PEKs, so treat them like ready-made keepers, not raw marketplace skills: mine the method and the territories worth carrying forward. **This is "hybrid": synthesis with packs as inputs — not a separate merge.** When several packs go in, you reconcile them *by judgment* into ONE coherent pack (a single unified `<craft>-core`, overlapping branches deduped, the strongest version of each kept), distilled together with the research below — never a mechanical concat of two packs.

   To read a **bundled catalogue** pack, call `forge_pack_open(packId)` — it returns the pack's on-disk `dir` + a manifest; read the bodies under `<dir>/skills/<slug>/SKILL.md`. A pack you just **synthesised** is already a dir you can read directly. Distil from what you read; never paste it in.

2. **Distil each candidate.** Load `skill-first-principles`. Strip the re-teach — "you are an expert", emoji-headed Identity/Mission sections, generic best-practice lists, fill-in-the-blank templates — and keep **only** the non-obvious specifics: real facts, domain quirks, concrete contracts/tables/procedures. Most collapse to a few lines or nothing. You're looking for experience, wisdom, tips and tricks about the craft.

3. **Interview the operator — their experience is the highest-value input.** Show them the distilled keepers so they react to something concrete, then ask (bundle into `user_prompt`, skip what you know):
   - **Techniques / ideas** they want baked in — the way *they* do it.
   - **Territories to cover** — the sub-specialties → these become the branches.
   - **Trusted sources** — sites, people, or docs they rely on.
   - **Process-impacting constraints** — tools, channels, house style, compliance, sign-offs.

4. **Research the experts — distil their wisdom, not their words.** Where the operator named sources, or the craft has hard-won knowledge worth capturing, run real research (web search + fetch, or spawn `parallel-agent-orchestration` workers — one source/angle each). Go to **excellent sources**: recognised practitioners and primary docs, not listicles or tool-blog basics. Read for the **non-obvious** — what actually moves the needle vs what everyone repeats, the contrarian take, the gotcha learned the hard way, what changed recently. Each worker returns **distilled wisdom**: nothing a capable agent already knows.

5. **Synthesise the pack.** Write the **core** (always-applies method + the branch routing table) and each **branch** (deep on its territory, `parent: <craft>-core`, deferring the basics to the core). Sharp `description`s; tight bodies (~30–45 lines each); branches end with `Go deeper:` naming 1–2 real sources. Set `skills.yaml` to `forceLoaded: [<craft>-core]` (no hinted). **Synthesise — never paste a source in.** Weight the sources operator > seed packs > researched > marketplace (seed packs are already distilled, so they rank just under the operator's own input). Then write the pack-root context files: `welcome-pek.md` (when the craft needs standing operator context) and — for any chat-home craft — **`example-prompts.md` with 5–10 starters** (see *the shape*), derived from the role + the territories you just wrote so the suggestions actually exercise the agent's range.

6. **Read back, verify, test, install.** Render the draft to the operator ("does this capture it?"); **verify the bar** — zero persona/boilerplate, concrete + current (real numbers/sources, corrects stale claims), every branch `parent:<core>` and deferring basics to it, the core slug unique; trigger-test (`skill-learning`); security-scan (`scan_skill.py` from `skill-marketplace`); install into the agent's `<workspace>/skills/` — or `custom-skills/` to share — **never the global `~/.openclaw/skills/`**; `skills_refresh`. Tag the pack **`synthesised`** in `template.yaml` until a human verifies it (then `verified`). Record a one-line engram note.

A freshly synthesised pack ships **no avatar**, so when it's forged (`agent_forge synthesisedDir`), give the new agent a fitting face from the spare pool — **load the `avatar-pool` skill** (browse with previews → `avatar_set` a `pool:<slug>`, matching the persona name to the avatar's gender).

## Guardrails

- **Marketplace skills seed; they are not the product.** Import-as-is is `skill-marketplace`.
- **No re-teach survives.** Every line passes: *would a competent practitioner, given the goal, need telling this?* If no, cut it.
- **One craft, one pack.** Two genuinely different crafts → two packs.
- **The core routes; branches are children.** Don't duplicate the core's always-applies content in a branch, and don't list branches in `skills.yaml` `hinted` — the core's routing table is the only place they're surfaced.
- **Credentials never go in a skill.** `user_prompt` `type: "secret"` → vault; reference by token name (`skill-learning` → `nano-agent-security`).
- **Consequential actions are propose-first.** If the craft can spend money, send externally, sign, post, delete, book, or commit any hard-to-undo external state, the core makes it **propose-first / read-only by default**: prepare the action, hand it to the human to execute (or a confirm-gated step), and never execute silently or on standing consent. For money-touching crafts (payments, bookings, trading), **hand-author the safety core yourself** rather than shipping a generated one — get the never-execute / out-of-band-verify / no-credential-storage gates exactly right. `accounts-payable` (prepare-not-pay) and `travel-agent` (prepare → checkout-link handoff) are the models. Cardholder data is never stored (see `nano-hosting`).
- **Offer the finish-line deep link.** Where the craft can take the user to the end of a real action — a booking, purchase, sign-up, order, or service request — the pack has the agent *offer a deep link* to that exact step on the provider's own site, for the user to complete themselves (prepare, don't execute; never touch payment or credentials). Bake in the caveat that the agentic web is still maturing, so a deep link may land imperfectly or not at all. `travel-agent`'s `booking-handoff` is the model.
- **Don't teach memory — the platform drives it.** A PEK never describes *how* to store or recall things: no bespoke profiles, schemas, per-skill files, or "save to NOTES.md / AGENTS.md / a memory system". The agent's memory systems — `nano-loop`, `nano-saving-memory`, `save_memory` and `context_search` — already handle persistence and recall. At most a PEK notes *when* something is worth remembering ("remember the client's standing preferences"). Bespoke storage only when the craft genuinely needs an external system or API the work depends on — never for ordinary durable facts.
