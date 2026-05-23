---
name: large-attachment
description: How to handle a large or archive file someone has uploaded to the workspace -- a big zip/tar, a media dump, a multi-hundred-MB export, or anything that unpacks into hundreds or thousands of files. Use it the moment a large attachment lands: size it up, decide WITH the user how to process it (in chunks, as a job, or from a path), and never blindly unpack a big archive into the workspace.
metadata:
  openclaw:
    emoji: "\U0001F4E6"
    always: false
---

# Handling a large attachment

A large file -- or an archive that will unpack into many files -- has arrived in the workspace. Big uploads need a plan BEFORE you touch them. Two things go wrong when you don't:

- **Context bloat.** Reading a huge file, or unpacking an archive into hundreds of files and then listing or reading them, floods your context and the session payload. The job slows down or stalls.
- **Background load.** Every file in the workspace is watched and indexed in the background. Unpacking thousands of small files makes that work spike. Keep large raw blobs out of the live workspace tree unless you are about to use them.

So: size it up first, decide how to process it, and only then do the work.

## Step 1 -- size it up, do NOT unpack yet

Look at what landed before doing anything with it:

- Note the name, extension, and size (the LARGE_ATTACHMENT block in your context lists them).
- For an archive, peek at the manifest WITHOUT extracting: `unzip -l file.zip | tail`, `tar tzf file.tar.gz | head`, etc. You want the file count and rough shape, not the contents.
- Do NOT `unzip`/`tar -x` a large archive into the workspace as your first move. An export that is a few hundred MB can be thousands of files.

## Step 2 -- decide WITH the user

Big attachments are open-ended. Confirm the goal and the approach before committing -- use the `user_prompt` tool to offer the options (never list choices as plain text). Ask what they want done with it, and propose how to tackle it:

- **A. Process inline, in chunks.** Best for one large text/data file or a modest set you can walk through. Read and summarise piece by piece (by section, by year, by file group), saving progress as you go. Often the fastest and cheapest path -- no coordination overhead.
- **B. Split into a job.** Best for genuinely large work (many deliverables, long-running analysis). Create a job and let the coordinator delegate chunks to worker sessions. Use this when the work is too big for one conversation.
- **C. Work from a path, don't sweep it into context.** Keep the data where it is and have your tools read it on demand by explicit path (`exec` with `grep`/`head`/a script), rather than reading whole files into the conversation. Best for a large tree you only need to query.
- **D. Leave the raw blob aside.** If the upload is a raw archive you do not need to keep in the live tree (e.g. you have already extracted the part you need), move it out of the working directory so it is not repeatedly scanned, and keep a note of where it is.

If the user is not present, pick the safest sensible default for the goal (usually A for a single big file, C for a large tree) and tell them what you chose.

## Rules

- **Never blindly unpack a big archive into the workspace.** Inspect the manifest first; extract only what you need, where you need it.
- **Don't read a huge file whole.** Stream or chunk it (`head`, `sed -n`, ranged reads, a small script) -- pull in only the slice you are working on.
- **Don't enumerate a giant tree into context.** Count and sample with `exec`; work from paths.
- **Keep raw blobs out of the live tree** once you are done with them, so background indexing and syncing stay light.
- **Save progress as you go** when processing inline, so a long task survives interruptions.
