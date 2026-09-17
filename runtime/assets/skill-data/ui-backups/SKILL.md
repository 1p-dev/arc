---
name: ui-backups
description: "The Backups page (/admin/backups): the Export and Import workbench that moves project bundles or selected resources between instances as zip archives. Load when the operator asks how to back up, export, import, restore or move a project or chats; there is no agent tool, the operator drives it."
tags: [backups, backup, export, import, zip, archive, bundle, project-bundle, migrate, move, restore, memory-spaces, contacts, scheduled-tasks, global-skills, merge, planning, audit-log, chats, project-aware, informational]
parent: ui-admin
metadata:
  easy:
    emoji: "\U0001F4E6"
disable-model-invocation: true
---

# Backups -- Export / Import (/admin/backups)

Where the operator moves a coherent project, selected project resources or global skills in and out of the instance as zip archives. Project-linked tabs default to the project selected in the global header, but the operator can choose another project or All projects without changing the global selection. Talk about "exporting and importing your project and its resources", not snapshots, graphs or manifests.

The project model itself -- what a project groups, why jobs and scheduled tasks each belong to exactly one project, how membership and the Default fallback behave, and why the global UI project is not the same as a chat's project -- belongs to the `projects` skill; send anyone who needs that depth there rather than re-teaching scope on this page. When Projects is turned off for the instance there is effectively one Default Project, so the scope picker and Project Bundle just reflect that; export and import otherwise behave exactly as described.

Each tab is a route: `/admin/backups/<tab>` (`agents`, `skills`, `flows-jobs`, `workspaces`, `memory-spaces`, `scheduled-tasks`, `contacts`, `chats`, `import`, `audit`), with Project Bundle at `/admin/backups`. Link an operator straight to the tab they need.

## What each tab does

- **Project Bundle**: choose one project or All projects, then export its agents, workspaces, Memory Spaces, flows, jobs, scheduled tasks and contact lists through their normal exporters. Workspace files, private agent skills and secrets remain explicit options, and chats are an option that starts off because conversations and their uploads dominate size.
- **Agents**: pick agents within a project scope. Configuration always travels; private skills, workspace files and secrets are options.
- **Workspaces**: export workspace records and optionally their working files. Memory Spaces are not workspace exports.
- **Memory Spaces**: export registered systems with their contracts, settings, access rules and durable content. Their required workspace definitions are added automatically. Fold credentials never travel. A project Knowledge connection to a standalone Fold source is restored only when the target has one unambiguous matching local source.
- **Flows & Jobs**: choose project flows and jobs. Required workspaces, agents and flow providers are added as dependencies.
- **Scheduled Tasks**: export durable task definitions without instance delivery accounts or next-run timing state. A task needing a delivery account is restored disabled until reconnected.
- **Contacts**: export a whole contact list with its contacts and channel addresses. Provider credentials and channel account authentication do not travel.
- **Chats**: export whole conversations. A chat travels with its transcript, the files uploaded into it, its title, its project and the agent and subagent runs it is linked to. Its channel origin does not: a chat that arrived over a messaging channel restores as a web chat, because provider accounts stay target-owned. A chat that already exists on the target is kept, never overwritten -- to replace one, move it to Trash first and then import.
- **Skills**: the only global export surface. It contains the shared skill library and the operator's notes on built-in skills, with no project selector.
- **Import**: upload every archive part, choose a logical subset, map source projects and compatible dependencies, resolve clashes, review the exact server-generated plan, including project links and knowledge-source connections, then apply it.
- **Audit log**: a record of every export and import. A Details link opens the full entry.

## The parts operators get wrong (explain these)

- **Project scope and resource choice are separate.** Choosing a project limits which resources are eligible; the operator still chooses which resource types and individual items to include. All projects keeps shared resources once while retaining each selected membership.
- **There are three kinds of skill, and only two travel.** The shared library exports globally on Skills. An agent's private skills travel only with that agent when selected. Built-in skills never travel; only matching system notes do.
- **Import keeps existing items by default.** New items are created, clashes keep the target copy unless overwrite is chosen, and keeping an existing item does not silently add it to a project. Required dependencies are added to the plan, mapped to a compatible live target or shown as blockers. Fake placeholders and generic Clone choices are not offered.
- **Project mapping happens before writes.** Source Default always maps to target Default. Exact IDs map automatically, same-name matches require confirmation, and unmatched projects propose creation. Project memberships are written last, after the resources exist.
- **Paths and credentials are target-owned.** Imported workspaces and Memory Spaces receive safe target paths. Secrets only leave when explicitly included; Fold tokens, provider credentials and delivery account authentication never travel.
- **Standalone Fold sources are matched, not recreated.** Import restores a project's knowledge-source connection only when the archived source has one clear local match by durable identity or safe legacy identity. Missing or ambiguous matches are skipped and named in the reviewed plan; the operator reconnects the intended target source afterwards.
- **Every declared archive part is still required.** Partial import selects logical resources from a complete archive. Private download links expire, and multipart exports must be fully uploaded before preview.
- **An older archive asks for one target project.** An archive exported before project scope existed carries no project graph, so import places all of its project-linked resources into a single target project you pick. A legacy whole-Projects snapshot from that era is not replayed through the plan; import flags it as a legacy archive instead of overwriting your projects.

## Coverage

Informational: there is no tool to export or import for the operator. The work is in the browser: selecting scope and content, downloading the archive, uploading every part, reviewing the immutable plan and confirming apply. Explain what travels, what remains target-owned and why an item needs repair after import, then point the operator to the relevant tab.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Agents](/agents)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Agents -- `/agents`
- Skills -- `/admin/skills`
- Workspaces -- `/workspaces`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.
