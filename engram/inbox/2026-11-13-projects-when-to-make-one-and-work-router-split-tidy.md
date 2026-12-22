# Projects: when one is worth making, Arc setup's project question, and three lines the work-router split left

2026-11-13, for v4.0.25, skills only (no runtime code). Commits: `544e3573f0` (projects and Arc), `dc0da72f5a` (the three tidy-ups), `0bc6258c09` (the review's fixes), `8fa4548dec` (the ranking check's tag fixes). Pinned by `platform-tests/unit/projects-skill.test.ts` ("weighs a project for a separate domain against too many, and asks before making one"), `arc-skill-routes.test.ts` ("asks which project the arc belongs in, points to projects, and pins again after moving the chat") and `work-router-surface.test.ts` ("leaves storing a credential out of vault-router, asks no away operator for a coding tool, and delegates to a specialist").

## Frank's ruling on projects

His words: "have arc setup suggest the creation of a project if needed, or to at least suggest how projects work - one instance can manage home / work / hobbies / a specific business or group of businesses - and we should add that to the project skill in general - it's a good way of having seperate domains of information, but if it's overdone then it becomes annoying - so it's a balance".

- **`projects`** gains "## When a project is worth making": one instance holds separate domains (home, work, a hobby, one business, or a group of businesses as sub-projects under one parent); a project gives each domain its own chats, memory, files and teams, so search, lists and agents stay on it, and a parent's shared knowledge reaches its sub-projects by default; too many projects scatter work, make the operator switch and hide an answer in another project, outside the chat's search; so suggest one for a genuinely separate domain, keep related work together, and ask the operator first, never creating one unprompted. Its description gains "when a separate domain (home, work, a hobby, a business or a group of them) is worth a project of its own".
- **`arc-overview`** gains an interview question, "Is it an area of their life or work of its own, or part of one they already keep here?", which settles the Player One project the arc is built in (its folder, agents and memory space all sit in one). It suggests a project of its own when the chat's project is another domain or Default Project, with a sentence on what projects are for, and points to `projects` for the tools.
- **`arc-setup`** names the question in its list ("whether it needs a Player One project of its own"), one pointer only, since it is at its byte cap.

## Gotcha: a project switch drops the chat's skill pins

`project_current` (through `changeSessionProject` and `clearSessionSkillStateForProjectChange` in `runtime/src/sessions/session-skill-state.ts`) clears the chat's `loadedSkills`, its `skillsSnapshot` and every pin of kind `skill`. arc-setup pins `arc-manager` and `arc-common` before the interview, and a pin reaches the prompt only on the next run, so a main chat that moves into a new project mid-setup loses both. arc-overview therefore says: move the chat before anything is built, then pin both again, load `arc-setup` again, and build nothing in that run, as at the start. Tool loads survive the switch.

## The three lines the split left (`2026-11-13-work-router-rulings-and-cut.md`, "Open, for Frank")

- **vault-router's description** claimed "storing, saving" a credential. Storing belongs to `connect-credentials-router` (ruling 6). It now reads "the Vault and the credentials already in it: finding, using, granting, replacing or deleting ...", drops `vault-use`'s "create", and ends "A credential not yet in the Vault goes to `connect-credentials-router`". The not-for sentence avoids "store", "save" and "keep" on purpose: the keyword matcher (`scoreSkill` in `runtime/src/agents/skills/sync.ts`) scores every stem in the description, so a "not for storing" clause ties the two skills again (the first draft's "a new credential to keep" lifted vault-router on "keep my Stripe secret"). Tags: vault-router lost `connection` and `oauth` (it only routes those away) and gained its own verbs and object, `password`, `use`, `replace` and `revoke`, because without "saved" in its text it tied connect-credentials-router on "use my saved API key" and lost "replace a saved password"; connect-credentials-router gained `keep`. The test pins that neither vault-router's description nor its tags carry a store, save or keep word, and the new tags.
- **coding-router** asked an operator who said they were away which coding tool to use (Tier 2's harness card). Now: do not ask; take a harness whose setup skill's NOTES record it as installed and verified on this instance, on this machine; with none recorded, stay inline; say which and why in a line they will see when back, and carry on. Its description says so. The review caught that the first draft also named `oc_acpx_setup` as the readiness check: that tool writes `plugins.allow`, `plugins.entries.acpx` and the `acp` block through `mutateConfigSafely` and can need a gateway restart, so it is no check to run for someone who is away. The older "Cheap re-confirm only if unsure" line further down still calls it a report with no model call; true, but it also enables acpx, left as it was.
- **things-we-can-do** said "hand off via `job_create`" for specialist work. Now: "If the work belongs to a specialist agent, `delegate` to it rather than doing it inline; a job is only for the cases `work-router`'s job rule covers." Its "Coordinated multi-agent work" row named a job's coordinator alone; it now names this chat leading helpers while the operator is here (`orchestrating-parallel-agents`) and a job's coordinator when it runs without them, and the catalogue's keywords gained "orchestrate helpers".

## Sizes (bytes)

Before (main at `8356b00662`) to after: projects 13,128 to 14,080; arc-overview 7,737 to 8,472; arc-setup 16,383 to 16,362 (its cap is 16,383: the pointer cost was paid by "Setting up a new arc, as the main chat" in the description, "never from another arc's folder and its quirks", "(either loaded with `tools_load` if needed)" and "with every agent the arc uses a member of it"); vault-router 3,602 to 3,659; connect-credentials-router 4,641 to 4,647; coding-router 12,808 to 13,539; things-we-can-do 20,338 to 20,538.

## Checks

On the runners, for `c6eca142ce` (the same tree as `8fa4548dec` before the rebase onto main, which brought nothing on these paths): the skills index build (477 skills), `shipped-skill-descriptions`, `skill-search-facts`, `tool-summaries` and `context-search-hydrated` (4 files, 55 tests), and 14 platform files (133 tests: `arc-skill-routes`, `work-router-surface`, `projects-skill`, `nano-common-router`, `worker-responsibility-boundary`, `base-prompt-split-jobs-saving`, `heal-projects-skill`, `organize-projects-skill`, `project-setup`, `searchable-skill-moves`, `skills-hint-redundancy`, `search-skill-surface`, `team-skills`, `vault-tools`) on runner-4; `check-landing` on the ten changed paths on runner-a (boundaries, runtime and platform whole-tree), all passing. The stem diff (`dev-skills/skill-descriptions/scripts/stem_diff.mjs 8356b00662`) lists vault-router's dropped "storing, saving, create, provider, oauth, account" (all connect-credentials-router's words) and arc-setup's "player", none put back as tags.

The keyword ranking, with `scoreSkill`'s logic over the built index's 197 searchable skills (top of the list; before = main, after = HEAD):

| Query | Before | After |
|---|---|---|
| save my key | connect-credentials-router 1.00 = vault-router 1.00 | connect-credentials-router 1.00, then 0.67s (vault-router out of the top five) |
| store my API key | connect-credentials-router 1.25 = vault-router 1.25 | connect-credentials-router 1.25, vault-router 1.00 |
| keep my Stripe secret | backup-router 0.75, connect-credentials-router 0.50 | connect-credentials-router 1.00 |
| keep my API key safe | config-safety 0.90 | connect-credentials-router 1.20 |
| use my saved API key | vault-router 1.20 | vault-router 1.20 |
| replace a saved password | connect-credentials-router 1.00 = vault-router 1.00 | vault-router 1.33 |
| find my API key in the vault, grant an agent access to a secret, generate a random secret, delete a credential from the vault | vault-router first | vault-router first, same scores |
| connect my Google account with OAuth | connect-credentials-router 1.50, vault-router third 0.92 | connect-credentials-router 1.50, vault-router out of the top five |
| separate home and work projects | organize-projects 1.30, projects fifth 0.90 | projects 1.40 |
| should I make a new project for my hobby | projects not in the top five | projects 0.71, fourth (organize-projects and team-router 0.86) |
| use the browser to check a page, how do I use Claude Code, which coding tool to use | unchanged (the `use` tag moves nothing there) | unchanged |

## Review

An independent Sonnet review of the first two commits found: `oc_acpx_setup` as a readiness check (fixed); the job-rule citation reading as a rule about tools (reworded); arc-overview not saying where the project tools are (points to `projects`); the pin loss also dropping loaded skills and the build needing a run in between (fixed as above); "keeps each domain apart" reading as privacy against the skill's own parent-inheritance rule (reworded); "project" ambiguous in arc-setup, where an arc's projects are arc-repos ("a Player One project"). Not taken: a `searchSkills` ranking test against the real bundle (the string pin plus the ranking run below cover it, as the work-router round did); rewording vault-router's pinned `vault-use` row ("Create, search, list, use or import"), since `vault-use` does create items; dropping "work" from the projects description (the description already matched "work" by prefix through "workspace").

## Curation follow-up

Quick corrections: none beyond the skills. Obvious related files: `engram/concepts/projects/projects.md` (the projects skill's guidance), `engram/inbox/2026-11-13-work-router-rulings-and-cut.md` (its "Open, for Frank" list: the vault-router description, the coding-router harness card and things-we-can-do's `job_create` line are now done), `engram/inbox/2026-11-13-arc-divisions-interview-memory-spaces.md` (the interview's questions).

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.
