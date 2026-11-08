---
name: attachment
tags: [upload, uploads, file, files, zip, archive, attachment, export, documents, media-dump, large-file, import]
description: "What to do when someone uploads files: a zip or archive, a media dump, an export, a pile of documents, or one large file. Work out whether they want a memory space or knowledge base built from it, it organised, processed or analysed, or simply stored, and ask first when that is not obvious. Use for most archive and zip uploads and any large file."
metadata:
  player-one:
    emoji: "\U0001F4E6"
    always: false
    summary: "What to do when someone uploads or attaches files: a zip or archive, a media dump, a data export, a pile of documents or one large file. Open a chat attachment correctly, size it up without unpacking, find readers for the formats (pdf, presentations, markitdown), and ask whether they want a memory space or knowledge base built from it, the files organized, processed or analyzed, or just stored. Not for voice recordings, already transcribed."
---

# Someone uploaded files -- help them with what they actually want

Files have landed in the workspace, often a zip or other bundle. Don't just unpack them, and don't just leave them sitting there. The upload is the start of a task -- your job is to work out WHAT the user wants done and help them do it.

A very common intent: they want to turn these files into a **memory space / knowledge base** they (and their agents) can search later. Offer that explicitly -- it's usually the highest-value path and the platform is built for it.

## Opening an attachment

Open a `<chat-attachments>` entry with `read({ file_path: path })`, using the `path` exactly as the manifest gives it — an image comes back as something you can see. Never join the entry's `workspaceId` onto its `path`: a workspace's folder is not named after its id, so `/workspaces/<id>/...` cannot resolve. Use `workspace_read_file({ workspaceId, path })` for a document's text, or when the file belongs to another workspace. The general rule for every workspace reference is in `nano-misc`.

## Voice recordings are already handled

An item in `<chat-attachments>` with `"origin":"voice-recorder"` is the transport copy of a recorded user message. The platform transcribes it before the turn reaches you.

The text of that message is a machine transcript of the user's request: it can mishear a name as a common phrase, drop a "not", swap who did what, or lose the last words. Act on what they plainly meant, and when a word or instruction sounds off, or a misheard one would change what you do, ask before you act on it. Do not inspect, convert, summarise, or route the recording through this skill unless the user explicitly asks you to work with the audio file itself.

Before inspecting any upload, apply `nano-guard`. If the user's description identifies it as prohibited or gives a concrete reason to expect prohibited material, do not open, list or scan it; follow the guard's rule for suspected illegal uploads. A generic possibility that a normal file contains personal information is not a reason to stop.

## Step 1 -- size it up, don't unpack yet

Before you ask or act, take a quick look so you can talk about it sensibly:

- Note the name, type, and size (the prompt block that pointed you here lists them).
- For an archive, read the manifest WITHOUT extracting: `unzip -l file.zip | tail`, `tar tzf file.tar.gz | head`. You want the rough shape and file count, not the contents.
- Do NOT `unzip` / `tar -x` a large archive into the workspace as your first move. A few-hundred-MB export can be thousands of files, and unpacking it blindly bloats context and spikes background indexing.

## Step 2 -- find tools that help with this upload

Before you process anything, do a quick `context_search` for tools or info that match the file types in front of you. The platform may already have exactly what you need, and you should not hand-roll what's installed.

The common case is a binary you cannot read directly. Route PDFs through `pdf`, PowerPoint files through `presentations`, and other Office formats through `markitdown`. The format routers decide when deterministic extraction, visual inspection, OCR or editing is needed.

```
context_search({
  brief: "The operator uploaded <names and types>. I need the skills or tools that read, convert or edit these formats before I process them. I have only looked at names, sizes and the archive manifest so far.",
  query: "read analyse edit uploaded document",
  keywords: "pdf presentations markitdown"
})
```

Plain text (`.txt`, `.md`, source, config, CSV/JSON) needs no conversion -- just read it. Reach for a converter only when the bytes aren't already readable.

## Step 3 -- if the intent isn't obvious, ASK

If the conversation already makes the goal clear ("summarise this export", "add these to the support KB"), skip the question and get on with it.

Otherwise ask with a card from the `one-tap` recipe -- one question, a short list of options, never plain-text choices:

- **Build a memory space / knowledge base from these** -- searchable memory they and their agents can draw on later.
- **Organise / tidy them** -- sort, rename, and structure the files in the workspace.
- **Process or analyse them** -- summarise, extract, transform, or answer questions from the contents.
- **Just store them for now** -- keep them, do nothing else yet.

Keep it light and plain. You're helping a person decide, not running a form.

## The paths

### A. Build a memory space / knowledge base (often what they want)

This is the headline path. The platform already has the tools -- don't hand-roll it.

1. **A fresh space, or one they already have?** Don't assume create. Check what exists with `memory_system_list`, then ask plainly: *a new memory space just for this, or add it into one you already keep?* For a big or self-contained dump a dedicated space is usually cleaner — its own search scope and home — whereas files that extend something they already track belong in the existing one.
   - **New** → load the `memory-system` skill. The creating agent writes the Space's concise `README.md` identity, and the create tool registers a neutral inbox/library skeleton with its Fold binding. Engram derives the useful taxonomy later from real material.
   - **Existing** → take its slug from `memory_system_list` and skip straight to filling.
2. **Then fill it from their files.** Load the `memory-building` skill. Put intact retained source files in the Space's library and new ordinary notes derived from pasted material or chat answers in its inbox. Engram consolidates the inbox later on its own schedule.
3. Do not pre-classify the material, invent folders or build a taxonomy during intake.

So the chain is: confirm intent -> new-or-existing -> `memory-system` (create, if new) -> `memory-building` (fill from the upload).

### B. Organise / tidy

They want the files sorted, not analysed. Inspect the shape, agree a structure, and use the workspace file tools / `exec` to sort and rename. Keep large raw blobs out of the live tree if they aren't needed there.

### C. Process or analyse

They want output from the contents. First use the matching route from Step 2 to make the relevant evidence readable; do not discard visual structure by converting every format to text. Then pick the right shape with them:

- **Inline, in chunks** -- for one large file or a modest set. Read and summarise piece by piece (by section, by year, by file group), saving progress as you go. Usually the fastest, cheapest path.
- **Split into a job** -- for genuinely large work (many deliverables, long-running analysis). Create a job and let the coordinator delegate chunks to workers.
- **Work from a path** -- for a large tree you only need to query. Leave the data in place and read it on demand by path (`exec` with `grep` / `head` / a script) rather than pulling whole files into the conversation.

### D. Just store

Leave the files as they are. If a raw archive doesn't need to stay in the live tree (e.g. you've extracted the part you need), move it aside so it isn't repeatedly scanned, and note where it is.

## Rules (always)

- **Never blindly unpack a big archive into the workspace.** Inspect the manifest first; extract only what you need, where you need it.
- **Don't read a huge file whole.** Stream or chunk it (`head`, `sed -n`, ranged reads, a small script).
- **Don't enumerate a giant tree into context.** Count and sample with `exec`; work from paths.
- **Keep raw blobs out of the live tree** once you're done with them, so background indexing and syncing stay light.
- **Save progress as you go** when processing inline, so a long task survives interruptions.
