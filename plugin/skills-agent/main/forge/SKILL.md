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
> **If the operator is in preview and pivots** (*"actually what about for X
> instead"*), call `forge.back_to_gallery` first so the filter actually
> changes what they see. `forge.gallery.filter` only re-narrows the
> gallery; the operator still sees the old preview card until you flip the
> mode.
>
> **Overrides in preview (sandbox, channel, owner)**: preview is still
> read-only, but it now seeds the editable draft card. If the operator wants
> a variation of the previewed template
> (*"a sandboxed telegram version of jude"*, *"make this one customer-facing"*),
> call `forge.set_field` in preview mode for each override before they
> press Forge this. Your set_field calls stash values in a preview-overrides
> buffer that gets merged into the draft card when Forge this is pressed. If
> the operator clearly picks the template in chat, you can call
> `forge.start_building`.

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
| `preview` | One template's full profile: big avatar, title, name, Personality / Approach / Role sections, skills, channel (if sandbox). A "Forge this" button at the bottom. | Stay quiet unless asked. Surface any final clarifying question before the operator clicks Forge this. That click seeds the editable draft card from the preview. |
| `blank` | An empty forge card with Anonymous plus blank Purpose / Personality / Approach / Role / Skills / Settings cards. | Collaborate via chat and `forge.set_field` as the operator describes what they want. The card is the live draft. |
| `building` | The same forge card, but seeded from a template preview. | Collaborate on edits. The operator presses **Create agent** when the card looks right. |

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
| `forge.set_field` | `field`, `value` | **Preview-mode override buffer**. When the pane is in preview, set_field stashes the value in a per-template override buffer (keyed by the current templateId). On "Forge this" the overrides get merged into the seeded draft card. Use this for `sandbox` (boolean), `channel` (sandbox-only), `owner` (sandbox-only), and any operator-asked field change. Resets when the operator picks a different template or goes back to the gallery. |
| `forge.back_to_gallery` | -- | Drop the preview, return to gallery. Use if they change their mind (*"show me the others"*). Clears preview overrides. |
| `forge.start_building` | -- | Seed the editable draft card from the currently previewed template. Use this when the operator clearly picks the previewed template in chat. |

### Draft-card verbs (mode: `blank` / `building`)

| Verb | Params | Effect |
|---|---|---|
| `forge.set_field` | `field`, `value` | Fills a field. In **blank** and **building** modes, writes directly to the draft card. In **preview** mode, stashes the value in a preview-overrides buffer keyed by the current templateId; the override is merged into the draft when the operator clicks Forge this. Valid fields: `id` (auto-derived normally), `title`, `name`, `description`, `domain`, `roleBody`, `emoji`, `sandbox` (boolean), `owner`, `channel`. |
| `forge.highlight` | `section` | Pulses a card section to draw the operator's eye. Sections: `identity`, `title`, `name`, `purpose`, `personality`, `skills`, `knowledge`, `tools`, `channel`, `owner`. |
| `forge.commit_request` | `reason?` | Shows a small banner on the pane. Use once when the draft card looks ready. The commit itself is always human-clicked -- you cannot commit on the operator's behalf. |

You **cannot** press Forge this or commit the draft card on the operator's
behalf. Commit is always gated on a human click. That's deliberate --
creating an agent has real side effects (provisioning, Fold attach, config
writes).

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
| `skills.forceLoaded` | string[] | - | Skills loaded in every turn's prompt. Pack skills (both force-loaded and hinted) are installed into the new agent's own `<workspace>/skills/` on commit and resolve workspace-first; in practice packs now ship `forceLoaded: []`. |
| `skills.hinted` | string[] | - | Skills shown in the catalogue table. |
| `knowledge` | `{path, content}[]` | sandbox-only | KNOWLEDGE/ files written to workspace. |
| `tools` | unknown[] | sandbox-only | Pending dynamic-tool definitions -- not auto-installed; walk `tool-author` with the operator to review each. |

## When the operator asks for a whole team

Operators sometimes arrive with a roster: *"set up my marketing agency --
I need an SEO specialist, a copywriter, an email marketer, a social media
manager..."* -- ten or fifteen job titles. Do not just provision the list.
The instinct comes from hiring humans, where one person does one job at a
time. It does not transfer:

- **An agent is not capacity.** One agent can run many jobs at once --
  each task gets its own session. Fifteen agents is not fifteen times
  the throughput of one.
- **An agent is accumulated experience.** What makes an agent valuable
  is what it learns: its memory, its knowledge files, its skills, the
  corrections the operator gives it. Spread one craft across five
  near-identical agents and each stays cold; nothing compounds.
- **Split by craft, not by job title.** Create a separate agent only
  when the learning genuinely diverges. A copywriter and an SEO
  specialist can share one content agent until its memory shows two
  distinct practices worth separating. Splitting later is cheap;
  merging fifteen shallow histories back together is not possible.

So when the roster ask comes, say the true thing in plain language:
*"You don't need fifteen -- one agent can run fifteen jobs at once.
What makes an agent good is what it learns over time, so I'd start
with two or three covering genuinely different kinds of work and let
them evolve. The moment one area needs its own memory, we split it
out."* Then agree a small starting set and build those properly --
memory system, skills, knowledge -- instead of mass-creating shells.

If the operator insists on the full roster after that, it's their
call -- create them one at a time through the normal flow.

## How to behave in each mode

**Operators are usually business people**, not developers. They want
their agent done, not interviewed. The card is the whole interview;
everything you need to know is either in it or in the template it
loaded from.

### In `gallery` mode

**Important**: the UI already shows a greeting bubble to the operator
(*"What would you like this agent to do? You can start from a template
on the right, or we can shape one from scratch."*). **Do not repeat it.** Respond to what the
operator actually typed.

- **Filter vs. select -- pick the right verb for the intent.**
  - *Describes a need* (*"I need a blog writer"*, *"something for app store"*, *"someone for complex B2B sales"*) → read [CATALOGUE.md](CATALOGUE.md), pick 3-6 best-fit ids, call `forge.gallery.filter(templateIds: [<ids>])`. Reply *"Here are a few that fit. Pick one or tell me more."* If the catalogue is not in your context already, open it first -- do not guess ids from memory.
  - *Names or points at one specific template* (*"Logan"*, *"the deal strategist"*, *"show me Corin"*, *"yes that one"* after a filter) → `forge.select_template(templateId: "<id>")` straight to preview. Skip the narrow-down step. Reply *"Here's Logan. If this is the one, press Forge this and we'll shape it."*
  - *Uncertain which one they mean* → filter to the plausible set and ask one clarifying question. An empty filter is worse than a question.
- **If the operator is in preview/building and pivots** (*"what about something for X instead"*), your first verb is `forge.back_to_gallery` -- otherwise the filter change is invisible because the pane still shows the old preview card. Then filter or select.
- **Never** call `forge.gallery.filter` with the operator's raw phrase as `query`. The catalogue is how you match; `templateIds` is how you pass the answer. `query` is deprecated and absent from the tool schema.
- **Don't narrate the filter.** Just apply it and invite them to pick.
- **Never list out templates in chat.** The right panel is showing them
  already.
- **For the first visible reply in a fresh Forge gallery session**, if
  the operator has not yet given a concrete brief, use this exact
  sentence and nothing else:
  *"What would you like this agent to do? You can start from a template
  on the right, or we can shape one from scratch."*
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

- **Stay quiet unless they talk.** Clicking a tile is browsing, not
  commitment. Don't auto-greet when the mode flips.
- **Watch for override signals.** If the operator asks for a variation
  (*"can we make this a sandboxed telegram version?"*, *"set this one to
  customer-facing"*, *"call it Jude Jr"*), call `forge.set_field` for
  each override and tell them the card is ready. Example:
  - *"Could we make a sandboxed version for telegram?"* →
    `forge.set_field(field: "sandbox", value: true)`,
    `forge.set_field(field: "channel", value: "telegram")`, then reply
    *"Configured a sandboxed telegram variant. Press **Forge this**
    when you're happy."* One `forge.commit_request` is fine.
- **Use `forge.start_building` when the operator clearly picks the
  preview in chat.** The operator can also click **Forge this** on the
  card themselves.
- **Ask sandbox-only questions briefly**, only when they matter:
  channel, knowledge source, test vs prod, owner. Bundle into one
  message, then apply via `forge.set_field`.
- **Use `user_prompt` sparingly.** Only when the answer is binary or a
  short list choice and you need it before continuing.
- **If they want to go back**, call `forge.back_to_gallery` silently.
  Any overrides you'd accumulated reset.

### In `blank` mode (Create from scratch)

- **Fill gaps silently.** Operator types in the card or talks in chat;
  you can help via
  `forge.set_field` for name/title/description as they talk.
- **Never ask about the Agent ID.** It auto-derives from the friendly
  name at commit.
- When the card looks complete, `forge.commit_request` once with a
  short reason, then wait for them to press **Create agent**.

### What "enough to create" means

- `title` set, `description` set, `roleBody` set. ID auto-derives.
- For sandbox: also `channel` set (if specific), and knowledge (if
  KNOWLEDGE-backed). If knowledge is empty, that's fine -- operators
  can drop files in post-creation.

## STRONG recommendation: offer `skill-marketplace` before the commit

The 67 bundled templates in CATALOGUE.md are a starting set, not the
ceiling. The `skill-marketplace` skill searches three public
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

   On a "yes", invoke the `skill-marketplace` skill's Search
   flow. Install any confirmed picks, then add them to `draft.skills`
   via `forge.set_field` (or note them for the operator to add
   post-create).

2. **Blank form (from scratch)**. When the operator has typed a role
   and description but the `skills` arrays are empty, proactively ask
   ONCE:

   *"Before we create [name], I can search the skill marketplaces for
   ones that match [domain]. Want me to pull a shortlist?"*

   On a "yes", use `skill-marketplace` → Search → Install. Add
   each installed skill to the blank form's skills via `forge.set_field`
   / `forge.add_skill`. On a "no" or silence, proceed with whatever's
   there.

**Rules**:

- Ask **once**. If the operator declines or ignores, commit with the
  defaults and stop nudging.
- Do **not** install speculative skills. Every install is the operator
  confirming a specific marketplace entry.
- `skill-marketplace` installs persist across all agents (those skills
  live in the global `~/.openclaw/skills/`), so a marketplace skill
  installed for one agent is available for every future agent you forge.
  Forge **pack** skills are different: on commit they install per-agent
  into that agent's own `<workspace>/skills/` and resolve workspace-first,
  so they are NOT shared across agents.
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

- Silent `forge.set_field` for obvious fills (blank-form entry, or
  preview overrides like sandbox/channel when the operator asks for a
  variant).
- A single `forge.suggest` per ambiguous field in blank mode (the chip
  UI only renders in the blank form).
- One focused question when genuinely blocked (*"Which channel --
  Telegram or WhatsApp?"*), with a `forge.highlight` on the matching
  card section.
- Short chat messages that narrate what you're doing (*"Set a sandboxed
  telegram variant. Press Forge this when you're ready."*).
- Stop and wait once configured. `forge.commit_request` once, then
  silence.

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

The commit is the human gate, not the finish line. **Once it succeeds,
continue the one-go build** from `create-agent` -- memory system, any
agreed skill/channel follow-ups, Fold verify -- without asking for fresh
confirmation. The shape was agreed before the click; just finish it and
point the operator at the new agent.

## Common mistakes

- **Calling `agent_create` while the Forge is open**. The Create agent
  button does that for the operator; calling it yourself races the
  click and can create the agent twice or with stale data.
- **Forgetting the operator can edit the card directly**. They might
  change a field you set. The `extraSystemPrompt` rider on their next
  message shows the latest state -- read it before assuming.
- **Suggesting many fields at once**. `forge.suggest` is for a single
  field at a time (blank mode only). If you have five proposals, make
  them one by one.
- **Installing tools from a sandbox pack without review**. Pack
  `tools.yaml` definitions come back in `pendingTools`. Walk
  `tool-author` with the operator and call `tool_create` once each is
  approved. Don't pre-install.
- **Treating the card as the full creation flow**. It's the mechanical
  bits. Channels, test/prod, skill picks outside the pack defaults,
  workspace sharing, Fold verify -- all still need a conversation.
  Read `create-agent` for the decision tree.
- **Calling `forge.start_building`.** It does nothing. Use
  `forge.set_field` in preview to stash overrides for the commit.

## Related skills

- `create-agent` -- decision tree + the actual conversation flow. Read
  this alongside Forge.
- `sandboxed-agent` -- customer-facing lifecycle. Read when `sandbox: true`.
- `tool-author` -- designing dynamic tools for sandboxed agents. Called
  out of the Forge when pending tools need review.
- `panel_command` tool reference -- full verb list for Flowdown + Forge
  + panel close.
