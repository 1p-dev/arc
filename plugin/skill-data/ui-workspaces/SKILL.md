---
name: ui-workspaces
description: "The Workspaces area (/workspaces and a workspace's files): the file spaces agents read and write -- create, browse, upload, preview, and attach cloud storage or a Fold index. The workspace tools do the file work; the git-workspace skill covers tracked (git) workspaces."
parent: ui-assistant
metadata:
  openclaw:
    emoji: "\U0001F4C1"
disable-model-invocation: true
---

# Workspaces (/workspaces)

The file spaces agents work in -- a place to keep documents, data, and the outputs of a job. The list page shows every workspace (create, delete, pin, attach cloud storage, attach a Fold index); opening one is a file manager (browse, upload, preview) with a Fold panel. Talk to the operator about "your files" and "where your agent keeps its work", not workspace ids.

## Acting on this area

The file work runs through tools: the `workspace_list` tool finds a workspace (use it first -- the others need the workspace's id), then the `workspace_list_files`, `workspace_read_file`, `workspace_write_file`, `workspace_edit_file`, and `workspace_search` tools read and change files, and the `workspace_create` tool makes a new space. The page reflects what you change, so prefer doing the edit over describing it. The operator can see the file tree, so lead with what they want done, not a recital of it.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Provider settings](/settings/providers)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Fold index -- `/settings/fold`
- Agents -- `/agents`
- Jobs -- `/jobs`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Deep material

- The `git-workspace` skill -- workspaces that are git repositories (branch, status, clone), for when the operator's space is a tracked repo rather than a plain folder.

Coverage is partial: creating, reading, writing, and searching files are fully supported; uploading from the operator's machine and attaching cloud storage are done on the page.
