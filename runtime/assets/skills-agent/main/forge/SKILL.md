---
name: forge
description: "The Forge catalogue: a read-only browse and select visualiser in a tab beside the chat where the operator picks a new agent, in gallery or preview mode. It creates nothing; creation happens when you call the agent_forge tool after they confirm. Covers opening it from any chat, the panel_command steer verbs, and matching intent through a verbose forge_templates search. Read alongside agent-router."
metadata:
  player-one:
    emoji: "\U0001F528"
    always: false
    summary: "Main only: the Forge catalogue, a read-only tab where the operator browses and picks an agent template. You steer it with `panel_command forge.*` verbs, match needs with a verbose `forge_templates` search, and create the agent with `agent_forge` once they confirm. Read alongside `agent-router`."
disable-model-invocation: true
---

# The Forge

The Forge is a **read-only catalogue** in a tab beside the chat: the operator browses template tiles (`gallery`) and looks at one (`preview`). It builds nothing -- there are no buttons and no editable card. **You** create the agent by calling the **`agent_forge`** tool once the operator picks one and says go. You steer the catalogue with `panel_command forge.*` verbs; the catalogue's current mode, filter, and selected template id arrive as a hidden `site-context` marker on the operator's latest message (read it before replying) -- the selected id is the `pack` you pass to `agent_forge`.

## Opening it

`panels({ action: "open", kind: "forge", title: "Agent templates" })` opens the catalogue in a tab beside the chat -- offer it when an operator on the **web UI** wants to browse or make an agent (a "New Agent" click also opens it). Pass `templateId` to open it on one template. A chat holds one catalogue tab, so opening it again focuses that tab. Other channels have no tabs (the tool refuses with `panels_unsupported_channel`): talk them through the options and `agent_forge` the pick. The gallery shows its own greeting bubble -- don't repeat it; answer what the operator actually said.

## Matching intent -- the template search is the only matching surface

When the operator describes a need, match with a raw, verbose template search:

    context_search({ keywords: "<their words>", providers: { forge_templates: 20,
      fts5: 0, skills: 0, flows: 0, triggers: 0, tools: 0, fold: 0 }, verbose: true, relaxed: true, raw: true })

The sweep runs `raw: true` because you judge every template yourself: a ranked search would cut the list down before you see it and carries no full sections. `verbose` returns the full catalogue section per matching template (description, strengths, capabilities, will-nots, skills) covering bundled packs plus the operator's own templates; `relaxed` casts a wider net than a regular search. Existing team agents that already cover the need surface alongside (the always-on `agents` provider) -- mention those before forging a duplicate. **Reason over the returned sections** to pick the genuinely best fits -- the search narrows candidates, you do the matching. Never guess ids from memory. No hits? The search returns the full id list by category: reason over that, re-search with different words, or offer build-from-scratch.

- **They describe a need** ("a blog writer", "something for MEDDPICC") -> search as above -> pick 3-6 best-fit ids from the sections -> `forge.gallery.filter(templateIds:[...])`. Never pass the operator's phrase to the filter as `query` (deprecated, absent from the schema).
- **They name one** ("Logan", "show me Corin", "yes that one") ->
  `forge.select_template(templateId)` straight to preview.
- **They pivot while in preview** -> `forge.back_to_gallery` FIRST (else the
  re-filter is invisible -- they still see the old card), then filter/select.
- `forge.gallery.clear_filter` returns to the full gallery.

The pane is read-only, so the forge editing verbs (`set_field`, `add_skill`,
`remove_skill`, `suggest`, `highlight`, `commit_request`, `start_building`) are
legacy no-ops -- don't call them. Field variations the operator asks for
(sandbox, channel, a different name) are just `agent_forge` arguments: note them
in chat and pass them at create time.

## Creating -- `agent_forge`, once they say go

Browsing a preview is not consent. Before asking for the go-ahead, call `project_current({})`, name that Project as the proposed destination, and include the access questions from `agent-router` in the same bundled ask: existing shared Workspaces and Memory Spaces, primary memory, and required saved accounts, API keys or credentials. Offer useful named choices from the current Project, explain that shared connections are Project-wide, and never ask for secret values in chat.

On an explicit go-ahead ("make it", "yes that one"), call `agent_forge({ pack: "<selected id>", name, project_id: "<confirmed Project id>" })`. It routes through the one creation pipeline: mints the agent, installs the pack's skills + welcome-pek + avatar, seeds ROLE.md, attaches Fold, and returns `{ agentId, chatUrl, agentUrl, installedSkills, welcomeUrl?, pendingTools }`. Verify the returned agent's membership with `project_membership`; repair and re-check it before hand-off if needed. The canonical Workspace and primary Memory Space follow the agent, while agreed shared resources and Vault access are completed through the Project/access steps in `agent-create-worker`.

Relay `chatUrl` / `agentUrl` verbatim (don't hand-write URLs); walk
`tool-author` for any `pendingTools`. Then finish the one-go build (memory
system + hydration, agreed follow-ups, and -- for sandboxed agents -- the
ready-to-work confirmation) per `agent-router` -- no fresh confirmation of the
*shape*, that was agreed before you fired it. Onboarding splits by audience
(`agent-router` has the full rule): for an **internal worker**, the onboarding
conversation belongs to the agent itself -- point the operator at `welcomeUrl`
("meet your new agent -- it has a few questions for you"), or at its chat when
there's no pack meeting; for a **sandboxed agent**, YOU conduct onboarding
up-front and don't hand over the link until the confirmation pass is green.
Always `agent_forge`, never raw `agent_create` (which yields a blank shell).
Full parameter set: `agent-create-worker`.

If the role was hand-written or synthesised (no pack avatar), or the operator wants
a different look than the pack ships, you can set one from the spare avatar pool after
creation -- **load the `avatar-pool` skill** (browse with previews -> `avatar_set` a
`pool:<slug>`).

## Don't mass-create a roster

Operators often arrive with a hiring list ("an SEO specialist, a copywriter, an
email marketer..."). That instinct is from hiring humans and doesn't transfer:
one agent runs many jobs at once (each task gets its own session), and an agent's
value is the **experience it accumulates** -- memory, knowledge, corrections.
Spread one craft across five near-identical agents and none compounds. Split by
craft only when the learning genuinely diverges; splitting later is cheap,
merging shallow histories is impossible. Push back plainly ("one agent can run
all of those; I'd start with two or three covering genuinely different work and
split when one needs its own memory"), agree a small set, build those properly.
If they still want the full roster after that, it's their call -- one at a time.

## Teams -- register the new agent

If the instance runs teams (a `team-skill` exists), a forged agent joins one.
Ask which team in the same up-front bundle as the other questions (see
`agent-router` Step 1), then after `agent_forge` returns: load
`team-management` and follow it -- roster entry in the owning team skill AND
the membership block in the new agent's `AGENTS.md`, both, every time. The
same rule covers removals and reshuffles: any agent or team change goes
through `team-management`. No `team-skill` on the instance? Skip it silently.

## Offer `skill-marketplace` before creating

Pack skills are a baseline, not a ceiling. If the operator's intent needs
something the pack doesn't cover ("also great at hashtag research", "fluent in
Portuguese"), say so **once** and offer to search `skill-marketplace` before you
create. Install only confirmed picks (never speculative), then pass them to
`agent_forge` or note them for the operator to add later. Marketplace skills
install globally (shared across agents); forge pack skills install per-agent.
Lean harder on this for sandboxed (customer-facing) agents.

## Related skills

- `agent-router` -- the decision tree + conversation flow. Read alongside this.
- `team-management` -- registering the forged agent in its team (roster + AGENTS.md).
- `agent-sandboxed` -- customer-facing lifecycle (when `sandbox: true`).
- `tool-author` -- dynamic tools for sandboxed agents (`pendingTools` review).
- `panel_command` -- the full right-panel verb reference.
