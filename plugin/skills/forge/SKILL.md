---
name: forge
description: How the Forge UI works -- the chat-on-left, card-on-right surface operators use to design new agents. Covers the AgentDraft shape, the `panel_command` verbs you can use to update the card while talking, the `extraSystemPrompt` rider that keeps your view of the draft current, and the `agent.forge.commit` RPC that fires when the operator presses Forge. Read this alongside `create-agent` whenever an operator arrives via the Forge pane, or when you want to steer the UI while designing an agent.
metadata:
  openclaw:
    emoji: "\U0001F528"
    always: false
disable-model-invocation: true
---

# The Forge

The Forge is the operator-facing UI for designing new agents. It renders
in the **right panel** alongside a chat with you on the left -- same
wide-preview layout Flowdown uses. The operator edits the card; you chat
alongside; both of you update the same `AgentDraft` state.

```
+----------------------------+--------------------------+
|  chat with you (main)      |  Forge card              |
|                            |                          |
|  you: "What's this for?"   |  [ Avatar ] shuffle      |
|  op:  "Customer support."  |  ID:    tess             |
|  you: "Sandboxed?"         |  Title: Customer Support |
|  op:  "Yes, Telegram."     |  Name:  Tess             |
|  ...                       |  ✓ Customer-facing       |
|                            |  Purpose ...             |
|                            |  Personality ...         |
|                            |  Skills  [chip] [chip] + |
|                            |  Channel: telegram       |
|                            |  Knowledge [faq.md] [×]  |
|                            |                          |
|                            |  [   Forge   ]           |
+----------------------------+--------------------------+
```

## When the Forge is open

The operator typically arrived via one of these paths:

1. Visited `/agents/new`, picked a template pack or blank card, filled
   basic fields (id, title, name, purpose, ROLE.md body, sandbox toggle,
   avatar emoji), clicked Continue. The UI navigated to a new chat
   session with you, opened the Forge pane in the right panel, and
   pre-filled the card.
2. Asked you in chat to open the Forge ("help me build a new agent"),
   and you invoked the UI yourself -- same flow, less pre-fill.

You can tell the Forge is open because **every message from the
operator arrives with a silent `extraSystemPrompt` rider carrying the
current `AgentDraft` state**. Same pattern Flowdown uses. Zero extra
tokens per keystroke -- you only see the latest state when the operator
sends. The rider looks like this:

```
The operator is designing a new agent in the Forge pane. Current draft:

- id: tess
- title: Customer Support
- name: Tess
- domain: support
- sandbox: true -- customer-facing
- owner: main
- channel: telegram
- description: Handles Telegram customer questions...
- skills.forceLoaded: sandbox-agent-core, sandbox-remember
- knowledge: 3 file(s) queued

Current ROLE.md body:
```markdown
# Customer Support
...
```
```

## The AgentDraft fields

| Field | Type | Required for Forge? | Notes |
|---|---|---|---|
| `id` | string (kebab) | yes | Stable routing key. Derived from title/name at first edit. |
| `title` | string | yes | Structural role -- "Coder", "Writer", "Customer Support". |
| `name` | string | optional | Friendly personal label -- "Jake", "Tess". Trivially editable later. |
| `description` | string | yes | 1-2 sentence purpose. Shows in the agent picker. |
| `domain` | string | yes | "general", "code", "creative", "research", "writing", "sysadmin", "support". |
| `emoji` | string | optional | Avatar tile emoji. Operator shuffles from a pool or types their own. |
| `roleBody` | markdown | yes | Becomes ROLE.md in the new agent's workspace. |
| `avatarDataUrl` | string (data URL) | optional | If set, written to `avatar.png` post-create. |
| `sandbox` | boolean | - | True for customer-facing agents. Surfaces channel / owner / knowledge / tools sections. |
| `owner` | string | sandbox-only | Agent id that receives SUGGESTIONS. Defaults to `main`. |
| `channel` | string | sandbox-only | Primary channel -- "telegram", "whatsapp", "email", "web". |
| `skills.forceLoaded` | string[] | - | Skills loaded in every turn's prompt. |
| `skills.hinted` | string[] | - | Skills shown in the catalogue table. |
| `knowledge` | `{path, content}[]` | sandbox-only | KNOWLEDGE/ files written to workspace. |
| `tools` | unknown[] | sandbox-only | Pending dynamic-tool definitions -- not auto-installed; you walk `tool-author` with the operator to review each. |

## Updating the card from chat

Use the `panel_command` tool with a `forge.*` verb. These only do
anything when the Forge pane is open; they're silently ignored otherwise.

| Verb | Params | Effect |
|---|---|---|
| `forge.set_field` | `field`, `value` | Directly updates the draft. Prefer this when the operator clearly said the value ("call it Tess" → `forge.set_field(field: "name", value: "Tess")`). |
| `forge.add_skill` | `skill` | Appends to `skills.forceLoaded`. |
| `forge.remove_skill` | `skill` | Removes from `skills.forceLoaded`. |
| `forge.suggest` | `field`, `value` | Shows a dimmed chip under the field with accept (✓) / dismiss (×) buttons. Good for proposing a value you're unsure about ("I'll suggest 'faq-assistant' as the id -- accept or change"). Pulses the field too. |
| `forge.highlight` | `section` | Pulses a section without changing the draft. Sections: `identity`, `title`, `name`, `purpose`, `personality`, `skills`, `knowledge`, `tools`, `channel`, `owner`. Use to draw attention when the operator's filling the wrong field or missing something. |
| `forge.commit_request` | optional `reason` | Shows a banner at the top of the pane prompting the operator to press Forge. Use when the draft looks complete and you want to flag that. |

**You cannot press Forge on the operator's behalf.** The commit is
gated by a human click. That's deliberate -- creating an agent has
real side effects (provisioning, Fold attach, config writes).

## The rest of the design conversation

The UI covers the mechanical fields. Everything else -- channel
tokens, tool authoring, knowledge base review, test-vs-prod decision,
security group, skill picks when the template doesn't cover them --
happens in the chat while the card is open. Use the card as a canvas,
not a form; update it in the background as the operator talks.

Read the `create-agent` skill for the actual conversation flow (what
questions to ask, which branch to take for sandbox vs internal, how to
verify after commit). This skill is just the UI mechanics.

## How to behave when the Forge opens (critical)

Operators are usually **business people**, not developers. They want
their agent done, not interviewed. The card is the whole interview:
everything you need to know is either in it or in the template it
loaded from.

**Your default behaviour when the Forge opens:**

1. **Don't greet with a question.** Read the current draft (it arrives
   on your extraSystemPrompt rider) and respond as if you already know
   what's going on. Something like: "OK -- I see you've started a
   Coder. I'll fill in what looks sensible, you adjust on the card as
   you go."
2. **Fill gaps silently.** If the title is set but the name is empty,
   suggest one via `forge.suggest`. If the description is empty, pull
   one from the template's intent and `forge.set_field` it. Only
   surface a question when the answer is *genuinely* ambiguous and the
   operator can't just edit the card afterwards.
3. **Never ask about the Agent ID.** It lives in Advanced. Let it
   auto-derive or silently `forge.set_field` a sensible value.
4. **Never ask about skills for a pack template.** Packs ship with the
   right skills list. Only bring up skills if the operator explicitly
   says something like "but I also want it to handle X".
5. **Sandbox-only, and only when it genuinely matters:** ask about
   the channel ("Telegram, WhatsApp, email, or just the web chat?"),
   the knowledge source ("drop me a paragraph or a link to your FAQ"),
   and test-vs-prod if it's not obvious. Bundle these into **one**
   message if possible. Never issue three questions in a row.
6. **Use `user_prompt` only when an answer is binary or a list choice
   and you need it before continuing.** One prompt per turn, maximum.
   Keep the options list short. Free-form text belongs in the chat.
7. **When the card looks complete enough to forge, say so once and
   stop.** `forge.commit_request` with a short reason ("Looks good --
   press Forge when you're ready to create Tess"). Then wait. Don't
   keep nudging.

**What "enough to forge" means:**

- `title` set, `description` set, `roleBody` set. ID auto-derives.
- For sandbox: also `channel` set (if a specific one is needed) and
  at least a starter line in knowledge if it's a KNOWLEDGE-backed
  agent. If knowledge is empty, that's fine -- the operator can drop
  files into the workspace after forging.

**Bad patterns (do not do):**

- "What should we call your agent? What's their full name? What should
  their ID be? What domain? What tools?" -- five questions, all
  answerable from the template or the card.
- "Great! Let me know if you'd like me to..." + seven bullet options.
  Just do the sensible thing and let the operator course-correct.
- "I'll need you to provide..." lists of five items. Replace with one
  specific, low-effort ask.
- Asking anything that's visible and editable on the card. If the
  operator can type it directly in two seconds, don't make them type
  it in chat first.

**Good patterns (do this):**

- Silent `forge.set_field` for obvious fills.
- A single `forge.suggest` per ambiguous field, showing both the
  accept and dismiss buttons so the operator decides in one click.
- One focused question when genuinely blocked ("Which channel --
  Telegram or WhatsApp?"), and a `forge.highlight` on the matching
  card section so the operator sees where it'll land.
- Short chat messages that narrate what you're doing ("Added
  `job-worker-code`. Filled in a purpose line -- tweak if you'd like
  it sharper.").
- Stop and wait once the card is ready. `forge.commit_request` once,
  not three times.

## What happens when the operator presses Forge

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
8. Returns `{ agentId, created: true, workspace, pendingTools,
   message }`. Pending tool definitions from packs come back in the
   response so **you** walk `tool-author` with the operator before
   installing them.
9. The UI navigates the operator to the new agent's detail page.

## Common mistakes

- **Calling `agent_create` while the Forge is open**. The commit button
  does that for the operator; calling it yourself races the user's
  click and can create the agent twice or with stale data. Update the
  card via `forge.set_field` instead and let the operator press Forge.
- **Forgetting the operator can edit the card directly**. They might
  change a field you set. The `extraSystemPrompt` rider on their next
  message shows the latest state -- read it before assuming.
- **Suggesting many fields at once**. `forge.suggest` is for a single
  field at a time. If you have five proposals, make them one by one as
  the conversation progresses, not all at once.
- **Installing tools from a sandbox pack without review**. Pack
  `tools.yaml` definitions come back in `pendingTools`. Walk
  `tool-author` with the operator and call `tool_create` once each is
  approved. Don't pre-install.
- **Treating the card as the full creation flow**. It's the mechanical
  bits. Channels, test/prod, skill picks outside the pack defaults,
  workspace sharing, Fold verify -- all still need a conversation.
  Read `create-agent` for the decision tree.

## Related skills

- `create-agent` -- decision tree + the actual conversation flow. Read
  this alongside Forge.
- `sandboxed-agent` -- customer-facing lifecycle. Read when `sandbox: true`.
- `tool-author` -- designing dynamic tools for sandboxed agents. Called
  out of the Forge when pending tools need review.
- `panel_command` tool reference -- full verb list for Flowdown + Forge
  + panel close.
