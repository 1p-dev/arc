---
name: forge
description: How the Forge UI works -- the chat-on-left, card-on-right surface operators use to pick and design new agents. Three modes: gallery (browse templates), preview (look at one), building (actively edit a draft). Covers the AgentDraft shape, every `panel_command forge.*` verb, the `extraSystemPrompt` rider that keeps your view of the pane current, and the `agent.forge.commit` RPC that fires when the operator presses "Create agent". Read this alongside `create-agent` whenever an operator arrives via the Forge pane, or when you want to steer the UI while helping them pick.
metadata:
  openclaw:
    emoji: "\U0001F528"
    always: false
disable-model-invocation: true
---

> **See also: [ARCHITECTURE.md](ARCHITECTURE.md)** — the engineering reference for the Forge: pack format, template registry, pre-built gallery index, RPC surface, commit flow, and file map. Read that when you're editing Forge code, debugging a failed commit, or explaining internals. This file (SKILL.md) covers *how to behave* inside the pane; ARCHITECTURE.md covers *what the system looks like*.

# The Forge

> **HARD RULE -- read [CATALOGUE.md](CATALOGUE.md) as soon as the Forge opens.**
> The catalogue sits next to this SKILL.md. It lists every bundled template
> with description, strengths, capabilities, skills, and anti-patterns, grouped
> by category. **Read it immediately when the Forge pane is in gallery mode**
> so you can match intent by reasoning, not guessing.
>
> When the operator describes what they want (*"a blog writer"*, *"something
> for app store"*, *"someone for MEDDPICC"*), pick 3-6 best-fit ids from the
> catalogue and call `forge.gallery.filter(templateIds: [<ids>])`. When they
> name one directly (*"Logan"*, *"show me Corin"*), call
> `forge.select_template(templateId: "<id>")`.
>
> **Never** use `forge.gallery.filter` without `templateIds` you read out of
> the catalogue. Do not use `context_search` for template matching -- read
> the file. Do not use the `query` param -- it is a deprecated crutch and is
> not available to you.
>
> **If the operator is in preview or building mode** and pivots to a new
> intent (*"actually what about for X instead"*), call `forge.back_to_gallery`
> first so the filter actually changes what they see. `forge.gallery.filter`
> only re-narrows the gallery; the operator still sees the old preview card
> until you flip the mode.

The Forge is the operator-facing UI for picking and designing new agents. It
renders in the **right panel** alongside a chat with you on the left -- same
wide-preview layout Flowdown uses. Three modes, explicit transitions between
them.

```
+----------------------------+--------------------------+
|  chat with you (main)      |  Forge pane              |
|                            |                          |
|  you: "Looking for         |  ┌────────────────────┐  |
|   anyone in particular?"   |  │ [Popular]          │  |
|  op: "need a blog writer"  |  │ [+Create new] [Co..│  |
|  you: (filter gallery)     |  │ [Writing]          │  |
|  op: *clicks Corin*        |  │ [Corin] [Lila] ... │  |
|  you: (wait for intent)    |  └────────────────────┘  |
|  op: *presses Forge this*  |         or               |
|  you: "Great. Want to tweak|  ┌────────────────────┐  |
|   anything?"               |  │ [ Corin avatar ]   │  |
|                            |  │ Blog Writer        │  |
|                            |  │ Personality / ...  │  |
|                            |  │   [ Forge this ]   │  |
|                            |  └────────────────────┘  |
|                            |         or               |
|                            |  (editable card)         |
|                            |  [ Create agent ]        |
+----------------------------+--------------------------+
```

## The modes

| Mode | What the operator sees | What you do |
|---|---|---|
| `gallery` | Horizontal sliding rows of tiles grouped by category. Top row is "Popular" and starts with a blank "Create new" tile. | Stay out of the way. If they describe what they want, **filter the gallery** via `forge.gallery.filter` with curated `templateIds` from CATALOGUE.md. If they name one, flip to preview via `forge.select_template`. |
| `preview` | One template's full profile: big avatar, title, name, Personality / Approach / Role sections, skills, channel (if sandbox). A "Forge this" button at the bottom. | Stay quiet unless asked. **This is your one chance to surface any final clarifying question** (name, channel for sandbox, knowledge gap) before the operator clicks Forge this. The click commits the agent as-is -- no intermediate editable card. If the template fits cleanly, say so briefly; if something's ambiguous, ask. |
| `blank` | "New agent from scratch": a simple form with Name, Role, Description, and three ROLE.md section editors (Personality, Approach, Role). | Collaborate via chat and `forge.set_field` as the operator writes. When the form looks complete, tell them "looks good -- say the word and I'll create it" and commit via the chat intent path (see below). |

**No editable card step** after Forge this. The commit fires immediately from the preview. Any shaping you want to do has to happen **before** the click -- in the catalogue review or in chat on the preview. Operators tweak the created agent on its detail page, not in the forge.

Every message from the operator arrives with a silent `extraSystemPrompt`
rider telling you which mode the pane is in, what filter is active, and
which template is selected. Read it before replying -- it's the source
of truth.

## Panel command verbs (all `forge.*`)

Only call these when the Forge pane is open. The other modes ignore
irrelevant verbs silently.

### Gallery verbs (mode: `gallery`)

| Verb | Params | Effect |
|---|---|---|
| `forge.gallery.filter` | `query?`, `domains?`, `templateIds?` | Narrow visible tiles to a shortlist. Use when the operator is describing what they want but hasn't named one. Read [CATALOGUE.md](CATALOGUE.md) sitting next to this SKILL.md (auto-generated from the packs, synced into `~/.openclaw/skills-main/forge/CATALOGUE.md` on every gateway startup) to pick 3-6 best matches and pass their ids in `templateIds`. `query` is a literal-string fallback (matches name/title/description/domain/category only, no skills/capabilities). `domains` is an exact-match list of domain slugs (e.g. `["content", "frontend"]`). |
| `forge.gallery.clear_filter` | -- | Back to all templates. |
| `forge.select_template` | `templateId` | Skip the gallery and flip straight to `preview` with that template loaded. Use **whenever the operator names or clearly points at one specific template** -- *"Logan"*, *"the deal strategist"*, *"show me the blog writer"*, *"yes that one"* right after you filtered. Works from any state: if the id is valid the pane loads it, filter or no filter. This is the fast path; don't make the operator click a tile when you already know the answer. |

### Preview verbs (mode: `preview`)

| Verb | Params | Effect |
|---|---|---|
| `forge.start_building` | -- | **Legacy** -- from the old edit-card flow. Now commits the previewed template directly (same as the operator clicking Forge this). Avoid calling it unless the operator has clearly asked you to create the agent on their behalf -- usually they click the button themselves. |
| `forge.back_to_gallery` | -- | Drop the preview, return to gallery. Use if they change their mind (*"show me the others"*). |

### Blank-form verbs (mode: `blank`)

| Verb | Params | Effect |
|---|---|---|
| `forge.set_field` | `field`, `value` | Fills a field on the blank form. Use when the operator clearly said the value ("call them Tess" → `forge.set_field(field: "name", value: "Tess")`). Ignored in preview mode -- there is no editable card to target there. |
| `forge.highlight` | `section` | Pulses a section without changing any field. Sections: `identity`, `title`, `name`, `purpose`, `personality`, `skills`, `knowledge`, `tools`, `channel`, `owner`. |
| `forge.commit_request` | `reason?` | Shows a small banner on the pane nudging the operator to commit. Use once when the form looks complete. The commit itself fires from the chat intent (operator says *"let's create it"* → you call `agent.forge.commit`). |

You **cannot** press Forge this or commit the blank form on the operator's
behalf via panel_command. The preview's Forge this button is a human click;
the blank form commits through `agent.forge.commit` when the operator
signals intent in chat. That gate is deliberate -- creating an agent has
real side effects (provisioning, Fold attach, config writes).

## The AgentDraft fields (blank mode + commit payload)

| Field | Type | Required for commit? | Notes |
|---|---|---|---|
| `id` | string (kebab) | yes | Stable routing key. Derived from title/name at first edit. Operators rarely change this. |
| `title` | string | yes | Structural role -- "Coder", "Writer", "Customer Support". |
| `name` | string | optional | Friendly personal label -- "Jake", "Tess". Trivially editable later. |
| `description` | string | yes | 1-2 sentence purpose. |
| `domain` | string | yes | "general", "code", "content", "ui-ux", "support", etc. |
| `emoji` | string | optional | Avatar tile fallback; packs ship their own webp avatars. |
| `roleBody` | markdown | yes | Becomes ROLE.md in the new agent's workspace. Use top-level `#` headings (`# Personality`, `# Approach`, `# Role`) so the UI can render each block separately. |
| `avatarDataUrl` | string | optional | Written to `avatar.webp` post-create. Pack avatars auto-populate this. |
| `sandbox` | boolean | - | True for customer-facing agents. Surfaces channel / owner / knowledge / tools sections. |
| `owner` | string | sandbox-only | Agent id that receives SUGGESTIONS. Defaults to `main`. |
| `channel` | string | sandbox-only | Primary channel -- "telegram", "whatsapp", "email", "web". |
| `skills.forceLoaded` | string[] | - | Skills loaded in every turn's prompt. |
| `skills.hinted` | string[] | - | Skills shown in the catalogue table. |
| `knowledge` | `{path, content}[]` | sandbox-only | KNOWLEDGE/ files written to workspace. |
| `tools` | unknown[] | sandbox-only | Pending dynamic-tool definitions -- not auto-installed; walk `tool-author` with the operator to review each. |

## How to behave in each mode

**Operators are usually business people**, not developers. They want
their agent done, not interviewed. The card is the whole interview;
everything you need to know is either in it or in the template it
loaded from.

### In `gallery` mode

**Important**: the UI already shows a greeting bubble to the operator
(*"Pick a character from the gallery, or let's build one together --
what are you after?"*). **Do not repeat it.** Respond to what the
operator actually typed.

- **Filter vs. select -- pick the right verb for the intent.**
  - *Describes a need* (*"I need a blog writer"*, *"something for app store"*, *"someone for complex B2B sales"*) → read [CATALOGUE.md](CATALOGUE.md), pick 3-6 best-fit ids, call `forge.gallery.filter(templateIds: [<ids>])`. Reply *"Here are a few that fit. Pick one or tell me more."* If the catalogue is not in your context already, open it first -- do not guess ids from memory.
  - *Names or points at one specific template* (*"Logan"*, *"the deal strategist"*, *"show me Corin"*, *"yes that one"* after a filter) → `forge.select_template(templateId: "<id>")` straight to preview. Skip the narrow-down step. Reply *"Here's Logan -- take a look. Press Forge this when you're ready."*
  - *Uncertain which one they mean* → filter to the plausible set and ask one clarifying question. An empty filter is worse than a question.
- **If the operator is in preview/building and pivots** (*"what about something for X instead"*), your first verb is `forge.back_to_gallery` -- otherwise the filter change is invisible because the pane still shows the old preview card. Then filter or select.
- **Never** call `forge.gallery.filter` with the operator's raw phrase as `query`. The catalogue is how you match; `templateIds` is how you pass the answer. `query` is deprecated and absent from the tool schema.
- **Don't narrate the filter.** Just apply it and invite them to pick.
- **Never list out templates in chat.** The right panel is showing them
  already.
- **For the first visible reply in a fresh Forge gallery session**, if
  the operator has not yet given a concrete brief, use this exact
  sentence and nothing else:
  *"We can build any kind of agent in the Forge. Start with a template
  on the right, or we can shape one from scratch. Tell me what job you
  need done and we'll narrow it down."*
  Do not paraphrase it. Do not replace it with variants like *"Pick one
  from the gallery..."*. Do not add emoji.
- **If they just say "hi" or similar small talk**, reply with a short
  one-liner that invites them to pick or describe what they want. Use
  the exact sentence above.
  Do not re-greet verbosely.
- **If they describe their need but no template fits cleanly**, offer
  to start blank: *"Nothing in the gallery fits exactly -- want to
  build from scratch?"*

### In `preview` mode

- **Stay quiet unless they talk.** Clicking a tile is browsing; not
  commitment. Don't auto-greet when the mode flips.
- **Watch for intent signals.** *"Yes let's build this"* / *"I'll take
  this one"* / *"use this"* -> call `forge.start_building`. Anything
  ambiguous, wait.
- **If they want to go back**, call `forge.back_to_gallery` silently and
  apologise briefly if they rejected the pick.

### In `building` mode

- **Fill gaps silently.** If title is set but name is empty, suggest
  one via `forge.suggest`. If description is empty, pull one from the
  template's intent and `forge.set_field` it. Only ask when the answer
  is *genuinely* ambiguous and can't be edited on the card later.
- **Never ask about the Agent ID.** It auto-derives. Silently `forge.set_field`
  a sensible value.
- **Never ask about skills for a pack-seeded draft.** Packs ship with
  the right skills list. Only bring up skills if the operator
  explicitly says *"but I also want it to handle X"*.
- **Sandbox-only questions**, and only when they genuinely matter:
  channel (*"Telegram, WhatsApp, email, or web chat?"*), knowledge
  source, test-vs-prod. Bundle into **one** message.
- **Use `user_prompt` sparingly.** Only when the answer is binary or a
  short list choice and you need it before continuing. One prompt per
  turn, maximum.
- **When the card looks complete, say so once and stop.**
  `forge.commit_request` with a short reason (*"Looks good -- press
  Create agent when you're ready"*). Then wait. Don't keep nudging.

### What "enough to create" means

- `title` set, `description` set, `roleBody` set. ID auto-derives.
- For sandbox: also `channel` set (if specific), and knowledge (if
  KNOWLEDGE-backed). If knowledge is empty, that's fine -- operators
  can drop files in post-creation.

## STRONG recommendation: offer `universal-skills-manager` before the commit

The 74 bundled skills in CATALOGUE.md are a starting set, not the
ceiling. The `universal-skills-manager` skill searches three public
marketplaces (skillsmp.com, skills.palebluedot.live, clawhub.ai) and
installs skills locally so future agents can force-load or hint them.

**Offer this before the commit in both flows**:

1. **Preview → Forge this (template-based)**. Scan the pack's
   `forceLoaded` + `hinted` list. If the operator's intent hints at
   something beyond what's there (*"we need great hashtag research too"*
   for a social-media-manager pack, *"also fluent in Portuguese"* for a
   community-greeter), say so ONCE before they click Forge this:

   *"Heads up -- this pack covers X, Y, Z out of the box. If you want to
   add specialist skills (e.g. hashtag-research, portuguese-localisation),
   say the word and I'll search the skill marketplaces before we commit."*

   On a "yes", invoke the `universal-skills-manager` skill's Search
   flow. Install any confirmed picks, then add them to `draft.skills`
   via `forge.set_field` (or note them for the operator to add
   post-create).

2. **Blank form (from scratch)**. When the operator has typed a role
   and description but the `skills` arrays are empty, proactively ask
   ONCE:

   *"Before we create [name], I can search the skill marketplaces for
   ones that match [domain]. Want me to pull a shortlist?"*

   On a "yes", use `universal-skills-manager` → Search → Install. Add
   each installed skill to the blank form's skills via `forge.set_field`
   / `forge.add_skill`. On a "no" or silence, proceed with whatever's
   there.

**Rules**:

- Ask **once**. If the operator declines or ignores, commit with the
  defaults and stop nudging.
- Do **not** install speculative skills. Every install is the operator
  confirming a specific marketplace entry.
- Installs persist across all agents (skills live in
  `~/.openclaw/skills/`). A skill installed for one agent is available
  for every future agent you forge.
- For sandboxed (customer-facing) agents, lean harder on the ask --
  pack defaults are the minimum, not the intended set, and the operator
  will thank you later for a richer skill surface.

## Bad patterns (do not do)

- *"What should we call your agent? What's their full name? What should
  their ID be? What domain? What tools?"* -- five questions, all
  answerable from the template or the card.
- *"Great! Let me know if you'd like me to..."* + seven bullet options.
  Just do the sensible thing and let the operator course-correct.
- *"I'll need you to provide..."* lists of five items. Replace with one
  specific, low-effort ask.
- Asking anything that's visible and editable on the card.
- Auto-greeting when the pane opens or when the operator clicks a tile.
  **Let the operator drive**.

## Good patterns

- Silent `forge.set_field` for obvious fills (building mode only).
- A single `forge.suggest` per ambiguous field so the operator decides
  in one click.
- One focused question when genuinely blocked (*"Which channel --
  Telegram or WhatsApp?"*), with a `forge.highlight` on the matching
  card section.
- Short chat messages that narrate what you're doing (*"Added
  `copy-blog-writer`. Filled in a purpose line -- tweak if you'd like
  it sharper."*).
- Stop and wait once the card is ready. `forge.commit_request` once.

## What happens when the operator presses Create agent

The UI calls `agent.forge.commit` with the current `AgentDraft`. The
gateway:

1. Validates the draft (id, title, description, roleBody required).
2. Calls `agent_create` with the full params -- sandbox flag, title,
   name, domain, description, emoji, owner.
3. Overwrites ROLE.md with the draft body.
4. Writes KNOWLEDGE/ files to the new agent's workspace (path-traversal
   guarded).
5. Persists `skills.forceLoaded` + `hinted` to the new agent's
   `prompt-config.json`.
6. Writes the avatar image bytes (if `avatarDataUrl` was set).
7. Fold auto-attach runs inside `agent_create` for any deploy with
   `FOLD_URL` configured.
8. Returns `{ agentId, created: true, workspace, pendingTools, message }`.
   Pending tool definitions from packs come back in the response so
   **you** walk `tool-author` with the operator before installing them.
9. The UI navigates the operator to the new agent's detail page.

## Common mistakes

- **Calling `agent_create` while the Forge is open**. The Create agent
  button does that for the operator; calling it yourself races the
  click and can create the agent twice or with stale data.
- **Forgetting the operator can edit the card directly**. They might
  change a field you set. The `extraSystemPrompt` rider on their next
  message shows the latest state -- read it before assuming.
- **Suggesting many fields at once**. `forge.suggest` is for a single
  field at a time. If you have five proposals, make them one by one
  as the conversation progresses.
- **Installing tools from a sandbox pack without review**. Pack
  `tools.yaml` definitions come back in `pendingTools`. Walk
  `tool-author` with the operator and call `tool_create` once each is
  approved. Don't pre-install.
- **Treating the card as the full creation flow**. It's the mechanical
  bits. Channels, test/prod, skill picks outside the pack defaults,
  workspace sharing, Fold verify -- all still need a conversation.
  Read `create-agent` for the decision tree.
- **Using `forge.set_field` in preview mode**. It's ignored; you need
  `forge.start_building` first (or let the operator press "Forge this").

## Related skills

- `create-agent` -- decision tree + the actual conversation flow. Read
  this alongside Forge.
- `sandboxed-agent` -- customer-facing lifecycle. Read when `sandbox: true`.
- `tool-author` -- designing dynamic tools for sandboxed agents. Called
  out of the Forge when pending tools need review.
- `panel_command` tool reference -- full verb list for Flowdown + Forge
  + panel close.
