# The Knowledge tab's Index button is back: a project Workspace could not be indexed for three months

Date: 2026-10-27 UTC. Reported on dev-host: Dev-host told the operator to attach Fold to a project Workspace (the Example Org documents) from the workspace page, then found the option did not exist and that its own tools only check and pause indexing. It offered a Memory Space as a workaround.

## Cause

- The settled model (an internal note, concept `project-knowledge-and-context-access.md`): project default and standalone Workspaces start unindexed, and the operator indexes one deliberately from Workspace management.
- `bad3c2605e` (2026-07-30, "fix(ui): simplify workspace attach controls", no body, no recorded ruling) removed the Attach and Detach controls from `FoldPanel.tsx` and changed `ui-workspaces` to say "the `fold-tools` skill owns binding changes" and that Fold binding management "has tools". `fold-tools` said attaching is an operator action in the Control UI. No agent tool calls `fold.attach` (only agent creation, agent-workspace auto-attach and backup restore call `foldAttach`), and `attachWorkspace` in `ui/src/gateway/foldApi.ts` had no caller. Each guide pointed at the other and neither path existed.

## Fix (operator: "restore the button")

- `ui/src/components/workspace/FoldIndexPrompt.tsx`: an unattached Workspace's Knowledge tab shows "Not indexed" and **Index this workspace**; a confirmation names the token cost ("Indexing analyses each file, which uses tokens in proportion to the workspace's size") before `fold.attach` runs with the Workspace id only (slug and name default from the row; no subdir, so the whole Workspace is indexed). `FoldPanel` renders it and `WorkspaceFiles` reloads the binding on success.
- Detach was not restored: it deletes the index, and stays `fold.detach` on the operator's explicit request.
- Guidance: `fold-tools` says agents have no attach tool and to send the operator to the Knowledge tab; `ui-workspaces` names the button and drops the claim that binding management has tools; the `web-ui-pages` route row and the page's assist coverage note say the same.
- Pinned in `ui/src/test/workspace-knowledge-index-button.test.tsx`.

## Advice given for the case that raised it

The documents already live in a cloud-synced project Workspace, and the operator is trying to remove duplicates, so indexing the Workspace in place beats copying the files into a Memory Space.
