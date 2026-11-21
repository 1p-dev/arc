---
name: ui-workspaces
description: "The Files page (/workspaces): the workspaces agents keep their files in, each with Files, Cloud sync, Knowledge and Projects tabs. Load when the operator asks where their files are, how to upload or find one, how to sync a cloud drive, or whether a workspace is indexed or shared with a project."
tags: [files, workspaces, workspace, files-menu, upload, download, browse, preview, edit, connect-storage, cloud-sync, sync-now, full-resync, detach, onedrive, google-drive, dropbox, box, sharepoint, webdav, s3, sftp, knowledge, fold, indexing, use, use-and-update, manual, agent, job, download-as-zip, print, download-as-pdf, 3d, cad, stl, step-file, sync-history, add-folders, sync-all, add-existing, download-card]
parent: ui-assistant
metadata:
  player-one:
    emoji: "\U0001F4C1"
disable-model-invocation: true
---

# Workspaces (/workspaces)

The file spaces agents work in -- somewhere to keep documents, data, and the outputs of a job. The sidebar row that opens this area is called **Files**, under Manage; the spaces it lists are still called workspaces, on the page and in every tool. Send an operator to "Files" when telling them where to click, and the list itself opens with a short note explaining what a workspace is, alongside a button that asks you for more. Two surfaces:

- **The list** (`/workspaces`) -- every workspace, with create, pin, delete, and a **Connect storage** button for cloud drives. Searching it is the search box in its header row. Connected drives show as chips along the top; a workspace is typed Default, Manual, Agent, or Job. Fold summaries link to the specific item on the global `/admin/fold` page.
The list's type filters are routes: `/workspaces/manual`, `/workspaces/agent`, `/workspaces/job`, with All at `/workspaces`. They are matched ahead of `/workspaces/<id>`, so a workspace never shadows one.

- **A workspace** (`/workspaces/<id>`) -- opens on four tabs: **Files** (browse, upload, download, preview, search), **Cloud sync** (connected cloud folders and status), **Knowledge** (a Fold semantic index), and **Projects** (Use / Use and update connections, when Projects is enabled). A file clicked in Files opens as a tab beside the page, where it is read, played, edited and saved, and several can be open side by side; the round toggle at the top right (or Ctrl or Cmd with the backslash key) hides the tabs and brings them back. These tabs belong to the person's browser, not to a chat, so what they open there is not told to you. An agent's Workspace tab, a Memory Space's Files tab and a job's Files tab work the same way. A file with no viewer (a zip, an installer) shows a card with its kind and size and one **Download** button; 3D models and CAD files (STL, OBJ, GLB, STEP and the like) open in a 3D viewer (the `3d-models` skill); a document's file menu offers **Print** and **Download as PDF** where the file converts. The **...** menu at the end of the tab row holds **Download as zip**, **Delete workspace** (not offered on a default workspace) and, when it has cloud folders, **Sync all**.

An HTML file's tab redraws by itself when a picture, stylesheet or script it loads changes, so there is no need to ask for it to be reopened.

**Paste here** in the folder a copied file or folder came from makes a duplicate beside it, named `report (copy).pdf`, then `report (copy 2).pdf`, as a file manager names one. Pasted into any other folder that already holds the name, the copy is refused ("That name is already taken."), and the operator renames one of them first.

A copy (**Copy** then **Paste here**, or a drop answered with copy) refuses a hard link (a file that shares its contents with another name on the disk), because the copy would read that other file; so does a move to another workspace that has to copy because the two are on different disks. The toast names what failed, and the line under it names the hard-linked file by its path. Nothing of the copy is left behind, a destination folder the copy made included. To go on, the operator deletes the hard link or replaces it with an ordinary file, then tries again.

Markdown in a file tab shows embedded workspace pictures in both the preview and the visual editor. Use the picture's `workspace://` link or a path relative to the Markdown file.

Talk to the operator about "your files" and "where your agent keeps its work", not workspace ids.

**Project scope.** When Projects is switched on and a project is picked from the project row at the top of the sidebar, the list shows only that project's workspaces and a workspace you create here joins that project; the empty state offers **New workspace** and **Add existing...**: a list over the page of every Workspace in every project, each with its projects on one line. Ticked ones join the selected project for use, and the project stays selected; an agent's own Workspace reads "Follows its agent" and has no tick. Each Project has one standalone default Workspace with `manage` access, used by Jobs which do not choose another Workspace. It cannot be deleted while it remains the recorded Project default. It is intentionally not Fold-bound unless the operator chooses to index its files semantically; durable searchable knowledge normally belongs in a Memory Space. Agent-owned and Memory-owned Workspaces cannot replace it. Which projects a Workspace belongs to, and how to select another eligible default, is managed with the `projects` skill.

## Acting on this area

The file work runs through tools. Use the `workspace_list` tool first -- every other file tool needs the workspace's id. Then the `workspace_list_files`, `workspace_read_file`, `workspace_write_file`, `workspace_edit_file`, and `workspace_search` tools read and change files; the `panels` tool puts a file or folder in front of the operator in a tab beside the chat; and the `workspace_create`, `workspace_update`, and `workspace_delete` tools manage the spaces themselves. The page reflects what you change, so prefer doing the edit over describing it. The operator can see the file tree, so lead with what they want done, not a recital of it.

## Cloud folders (the Cloud sync tab)

A workspace can have folders from a cloud drive **synced into it**: OneDrive, Box, SharePoint, Google Drive, Dropbox, WebDAV, S3 or SFTP.

1. **Connect a drive** with the **Connect storage** button, which offers Google Drive, Dropbox, OneDrive (with SharePoint), Box, WebDAV, S3 and SFTP. Google Drive rides the Google Workspace connection. Dropbox, OneDrive and Box sign in through an app the operator creates in the provider's console (each tile says "through your own ... app"); when none exists yet the tile opens the project's setup chat, where the agent walks them through it, and when several accounts are connected it asks which one. WebDAV, S3 and SFTP use a credential form. Connecting only authorises the account; folders are chosen next.
2. **Choose which folders** sync in, and a direction -- **two-way**, **download** (cloud into the workspace), or **upload** (workspace out to the cloud).
3. Each synced folder then shows its state on the **Cloud sync** tab (**Add folders** attaches more) -- when it last synced, live progress with an ETA while a sync runs, a **Sync now** button (incremental) and a menu with **Sync history**, **Full resync...** (re-baseline both sides, slow) and **Detach...** (unlinks the folder but keeps the local copy). A folder whose listing once outgrew the sync's memory ceiling carries a note that it is now listed folder by folder, which uses far less memory and is slower; that is not a fault, and a **full resync** is what clears the note.

The `workspace_cloud_*` tools drive the drive providers: the `workspace_cloud_status` tool first (what can be connected, what already is, what is attached), then connect, browse, attach a folder with a direction, sync or detach it. Dropbox, OneDrive and Box need the operator's own provider app, which you set up with them in chat; the client secret goes straight to the vault through a secret field, never into the conversation, and the operator approves the sign-in in the browser. WebDAV, S3 and SFTP connect on the page because their setup uses a credential form. Once a folder is synced in, its contents are ordinary Workspace files for the file tools. The `cloud-drives` skill holds the flow and sync-error meanings.

Git repository metadata (`.git`) is excluded from every sync in both directions, because a two-way sync corrupts a repository rather than copying it. Tracked files sync normally; the repository itself does not travel. `cloud-drives` has what to tell an operator who asks.

## Knowledge and Projects

Knowledge shows the Fold source attached to the Workspace so its health, indexed contents and memory count can be inspected and its files found through semantic search. Its Fold identity links to the specific item on `/admin/fold`. File access alone does not imply semantic indexing, and a Project's default Workspace starts unbound intentionally. A Workspace with no Fold source shows **Index this workspace** here: the operator presses it and confirms the token cost, and indexing starts. No agent tool does this, so when the operator wants a Workspace searchable, send them to this tab. The `fold-tools` skill holds the binding detail; the `fold_status` tool reads runtime health and usage; the `fold_indexing` tool pauses, resumes or indexes; and the `context_search` tool searches an attached source.

Projects controls which projects can use a standalone Workspace and whether each may only **Use** its files or **Use and update** them. The `context_connections` tool inspects and manages these links when the agent has operator access. Agent-owned and Memory-Space-owned Workspaces follow their owner and are not linked independently here.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Fold](/admin/fold)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Fold -- `/admin/fold`
- Agents -- `/agents`
- Jobs -- `/jobs`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Coverage

Coverage is partial: creating, reading, writing and searching files, OAuth cloud setup/sync and project context connections have tools. Upload/download with the operator's device, WebDAV/S3/SFTP credentials and indexing a Workspace with Fold are handled on the page.
