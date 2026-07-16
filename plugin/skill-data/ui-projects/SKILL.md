---
name: ui-projects
description: "The Manage Project page (/project): a project groups one initiative's work, including agents, workspaces, memories, jobs, flows, scheduled tasks, contact lists, project-owned skills and context connections, and the selected project scopes the whole app. The page has Overview, Manage, Knowledge and Advanced tabs. Project Knowledge routes Agents, Memory Spaces, Workspaces and Fold Sources separately. Switching, pinning and creating projects is done from the global header project selector. Feature-gated: it may be off on a gateway."
parent: ui-assistant
metadata:
  openclaw:
    emoji: "\U0001F5C2"
disable-model-invocation: true
---

# Manage Project (/project)

A project is the box round one initiative's work -- everything that belongs together, kept together. Each project groups its **agents**, **workspaces**, **memories**, **jobs**, **flows**, **scheduled tasks**, and **contact lists**, so the rest of Easy shows just that work instead of the whole instance.

**Switching between projects happens in the global header, not on this page.** The current project's avatar opens the Dashboard. The dark clipped-name and chevron control beside it opens the project selector; the avatar itself does not. Search the list, pin favourites into the separated group at the top, use a row's pencil to open that project on the Manage tab, or manage/create projects from the footer. Row controls appear on hover on desktop and remain visible on mobile. The selected project scopes the whole app -- the agent, workspace, memory, job, flow, scheduled-task, contact-list and chat lists, search, the Messages feed, and the dashboard all narrow to it -- and anything the operator creates while it is selected joins it by default. Switching while the operator is on one item's own page (a chat, a job, an agent) lands them on the Dashboard, since that item may belong to the previous project; list pages simply refresh in place.

**`/project` manages the *currently selected* project** -- there is no separate all-projects list, and no per-project URL. It has four top-level tabs, each with its own route:

- **Overview** (`/project`) -- headline counts (chats, agents, jobs, automations), the project's recent chats, and a list of each kind of item with its count.
- **Manage** (`/project/manage`) -- the project's name, description, and avatar, plus Jobs, Flows, Scheduled Tasks, Contact Lists and project Skills. Search and bulk-add or bulk-remove items (jobs and scheduled tasks are **Move here**, since each lives in one project at a time). The large avatar opens a picker for an uploaded logo/image, a searchable business icon, generated initials, or the regular project icon. Name, description, and avatar edit controls appear only on this tab. Its nested **Project skills** route (`/project/manage/skills`) shows names, source library and visibility for skills owned by this project. File bodies load only when the operator opens a preview. **Always loaded** adds the full body to each project prompt; **Hinted** adds metadata until needed; **Searchable** stays out of the prompt; **Routed only** is an exact-name child used through another skill.
- **Knowledge** -- manages the selected project's **Agents** (`/project/knowledge`), shared **Memory Spaces** (`/project/knowledge/memory-spaces`), shared **Workspaces** (`/project/knowledge/workspaces`) and manually added **Fold Sources** (`/project/knowledge/fold-sources`). Adding a shared Memory Space or Workspace asks whether the project may **Use as knowledge** (`use`) or **Use and update** (`manage`). Primary agent Memory and canonical agent Workspaces follow their owner automatically. Global Memory is managed from the Memory Space's Access page.
- **Advanced** (`/project/advanced`) -- deletion safety. It shows the current impact, asks for a proposed migration destination, and starts a logged Site Assist review. The assistant inventories every chat and resource, proposes migrate/unlink/permanently-delete actions, and must get explicit confirmation before any write. The project itself is deleted last.

Talk to the operator about "your projects" and "the work in this one", not links and entity ids.

## Acting on this area

- **See what's there.** The `project_list` tool lists the operator's projects with a count of each kind of item; the `project_get` tool reads one project and what it holds. Use these to answer "what's in the Client X project" or "which projects do I have".
- **Switch this chat.** The `project_current` tool reads or moves *this chat's* project -- which changes what this conversation creates and searches. It does not touch the operator's global header selection, so say when you have moved the chat rather than assuming the UI followed.
- **Change a project itself.** Creating and renaming a project, and editing which items belong to it, are operator-facing admin actions -- the `project_admin` tool (create / update / delete / `repair_defaults`) and the `project_membership` tool (add / remove / replace an item's projects). `repair_defaults` safely restores required `main` and System membership. Deletion must follow the logged, confirmation-gated process in the `projects` skill; never collapse it into an immediate `project_admin` call. These tools are **operator/main only**; if they are not available to you, inspect with the tools above and hand the change to the operator or the page rather than working round it.
- **Manage project knowledge.** The `context_connections` tool is the shared server-side contract behind this tab. Use `inspect` for paged connection lists and `bulk_update` for project membership plus `use`/`manage` policy. Explicit Global Memory or Workspace actions apply across projects and Global `manage` needs strong confirmation. The current chat project is the default; pass the project explicitly when acting for the project selected in the UI. In Site Assist, guide the operator through the tab or hand the requested change to main. Load `context-sources` for the precise relationship and confirmation rules.
- **Work with project skills.** The Skills section is ownership, not membership: a skill there belongs to this project and takes precedence for agents working in it. Use the `skill-router` skill for the project skill tool contract. Keep project-owned work here; use the shared Skills page for instance-wide skills.

The page reflects membership changes live, so prefer making the change over describing it, and lead with what the operator wants done rather than reciting what they can already see.

## Feature-gated

Projects can be **switched off** on a gateway. When it is off there is no header selector and the page reads "Projects are not available on this gateway" -- the project tools will not be there either. Don't promise project scoping on an instance that doesn't have it.

## Related places

Selecting a project scopes these lists, so they are the common destinations from here. Each is shown to the operator as a readable label, never the bare path (`[Agents](/agents)`); or use the `page.navigate` panel command when they ask to be taken there:

- Agents -- `/agents`
- Workspaces -- `/workspaces`
- Memories -- `/manage/memories`
- Project Knowledge -- `/project/knowledge`
- Project Memory Spaces -- `/project/knowledge/memory-spaces`
- Project Workspaces -- `/project/knowledge/workspaces`
- Project Fold Sources -- `/project/knowledge/fold-sources`
- Jobs -- `/jobs`
- Active conversations in this project -- `/manage/active-agents/by-project/<projectId>`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Deep material

- The `projects` skill -- the platform model: what a project is (organisation, not a security boundary), how membership and inheritance work, that jobs and scheduled tasks belong to exactly one project, how System agents are locked into every project, and the full inspect-then-change routing to the project tools. Start there before reasoning about where something lives or moving work between projects.

Coverage is partial: listing projects, reading what one holds, and moving this chat's project are fully supported through the tools; creating, renaming, deleting a project and editing membership are the operator's -- on the page, or through the operator-only admin tools.
