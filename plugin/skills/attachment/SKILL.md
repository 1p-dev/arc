---
name: attachment
description: What to do when someone uploads files -- a zip/archive, a media dump, an export, a pile of documents, or one large file. Work out what they actually want (build a memory space / knowledge base from it, organise it, process or analyse it, or just store it) and assist. If the intent isn't already obvious, ASK first with user_prompt. Use it for most archive/zip uploads and any large file. Pairs with memory-system (create) and memory-building (fill).
metadata:
  openclaw:
    emoji: "\U0001F4E6"
    always: false
---

# Someone uploaded files -- help them with what they actually want

Files have landed in the workspace, often a zip or other bundle. Don't just unpack them, and don't just leave them sitting there. The upload is the start of a task -- your job is to work out WHAT the user wants done and help them do it.

A very common intent: they want to turn these files into a **memory space / knowledge base** they (and their agents) can search later. Offer that explicitly -- it's usually the highest-value path and the platform is built for it.

## Voice recordings are already handled

An item in `<chat-attachments>` with `"origin":"voice-recorder"` is the transport copy of a recorded user message. The platform transcribes it before the turn reaches you.

Treat the transcript as the user's request. Do not inspect, convert, summarise, or route the recording through this skill unless the user explicitly asks you to work with the audio file itself.

Before inspecting any upload, apply `nano-hosting`. If the user's description indicates that it may contain prohibited data, do not open, list or scan it; load `hosting-data-policy` and follow its confirm-before-removal path.

## Step 1 -- size it up, don't unpack yet

Before you ask or act, take a quick look so you can talk about it sensibly:

- Note the name, type, and size (the prompt block that pointed you here lists them).
- For an archive, read the manifest WITHOUT extracting: `unzip -l file.zip | tail`, `tar tzf file.tar.gz | head`. You want the rough shape and file count, not the contents.
- Do NOT `unzip` / `tar -x` a large archive into the workspace as your first move. A few-hundred-MB export can be thousands of files, and unpacking it blindly bloats context and spikes background indexing.

## Step 2 -- find tools that help with this upload

Before you process anything, do a quick `context_search` for tools or info that match the file types in front of you. The platform may already have exactly what you need, and you should not hand-roll what's installed.

The common case: a binary you can't read directly (PDF, Word, Excel, PowerPoint, Outlook `.msg`, images, audio). The `markitdown` skill converts all of those to Markdown so the contents land in your context -- it's the default bridge for office/PDF doc types. Search turns up format-specific helpers too (e.g. `nano-pdf` for editing a PDF rather than reading it).

```
context_search({ query: "convert pdf office document to markdown", keywords: "markitdown" })
```

Plain text (`.txt`, `.md`, source, config, CSV/JSON) needs no conversion -- just read it. Reach for a converter only when the bytes aren't already readable.

## Step 3 -- if the intent isn't obvious, ASK

If the conversation already makes the goal clear ("summarise this export", "add these to the support KB"), skip the question and get on with it.

Otherwise ask with `user_prompt` -- one question, a short list of options, never plain-text choices:

- **Build a memory space / knowledge base from these** -- searchable memory they and their agents can draw on later.
- **Organise / tidy them** -- sort, rename, and structure the files in the workspace.
- **Process or analyse them** -- summarise, extract, transform, or answer questions from the contents.
- **Just store them for now** -- keep them, do nothing else yet.

Keep it light and plain. You're helping a person decide, not running a form.

## The paths

### A. Build a memory space / knowledge base (often what they want)

This is the headline path. The platform already has the tools -- don't hand-roll it.

1. **A fresh space, or one they already have?** Don't assume create. Check what exists with `memory_system_list`, then ask plainly: *a new memory space just for this, or add it into one you already keep?* For a big or self-contained dump a dedicated space is usually cleaner — its own search scope, its own home — whereas files that extend something they already track belong in the existing one. (Especially worth asking on a large dump; a pile of someone's own files often wants its **own** space with a tidy-once-then-leave-alone `user/` area, which `memory-system` sets up.)
   - **New** → load the `memory-system` skill (the create router — it designs READ.md / WRITE.md, picks a style, registers the system and its Fold binding) and set it up first.
   - **Existing** → take its slug from `memory_system_list` and skip straight to filling.
2. **Then fill it from their files.** Load the `memory-building` skill -- it runs the guided capture session: it reads the system's WRITE.md, takes the uploaded files (and any paste / chat answers), and files each into the inbox per the contract. The engram agent consolidates them later on its own schedule.
3. You don't summarise or invent content -- you file what they gave you, the way WRITE.md directs.

So the chain is: confirm intent -> new-or-existing -> `memory-system` (create, if new) -> `memory-building` (fill from the upload).

### B. Organise / tidy

They want the files sorted, not analysed. Inspect the shape, agree a structure, and use the workspace file tools / `exec` to sort and rename. Keep large raw blobs out of the live tree if they aren't needed there.

### C. Process or analyse

They want output FROM the contents. First make the contents readable -- if they're in a binary format (PDF, Office, image, audio), convert with `markitdown` (see Step 2) before you try to read them. Then pick the right shape with them:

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
