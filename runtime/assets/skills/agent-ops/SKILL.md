---
name: agent-ops
description: Operational guidelines for file editing, config safety, workspace directories, delivering files, and platform formatting. Read when working with files, config, or delivering output.
metadata:
  player-one:
    emoji: "\U0001F4CB"
    always: false
    summary: "Working rules for any agent editing files or config or handing a file to the operator: edit rather than rewrite, config.patch at root level and retrying its errors, never touch 1p.json, where files go in the workspace (apps, repos, misc, tmp), saving an image, video, PDF or document for the operator with workspace_write_file and a real workspace UUID, and the direct save_memory route for remember-this. Read before config, file or output-delivery work."
disable-model-invocation: true
---

# Agent Operations

Day-to-day operational guidelines for working in your workspace.

## File editing

Use the `edit` tool for targeted changes to existing files -- do not rewrite the whole file with `write` unless creating from scratch or the majority is changing. Edit replaces exact text matches, so it is precise and low-risk.

## Config and JSON safety

**Never rewrite a config file in full.** LLMs frequently introduce subtle formatting errors (escaped newlines, missing commas, encoding issues) when regenerating large structured files.

1. **Use `edit`, not `write`**, for any change to an existing `.json`, `.yaml`, `.yml`, or `.toml` file. Replace only the specific lines that change.
2. **Validate before writing.** If you must write a full JSON file (new file or unavoidable rewrite), validate first: `node -e "JSON.parse(require('fs').readFileSync('/path/to/file','utf8'))"` or equivalent.
3. **`1p.json` is off-limits.** Never read or write `1p.json` directly. Use the `gateway` tool or `site_admin` tool. If neither supports the change, ask the operator.

### config.patch usage

**Always patch at root level.** Pass the section name as a key inside the `raw` object -- do NOT use `path` with the section's children as `raw`. The `path` param is for reading subsections, not for scoping writes.

```
✅ runtime config.patch raw: {"hooks": {"enabled": true, "token": "..."}}
❌ runtime config.patch path: "hooks" raw: {"enabled": true, "token": "..."}
```

The second form fails with "Unrecognized keys" because it tries to validate the children against root schema.

### Error handling -- retry, don't improvise

If `config.patch` or any tool call fails, **read the error and retry** -- do not invent a workaround. Common traps:
- **Rate limit** (`retry after Ns`): wait and retry the same call. Do not assume the schema rejected your input.
- **Validation error**: use `config.schema.lookup` to check the actual schema before retrying.
- **Never create alternative storage patterns** (random files, new directories) because the proper tool failed. Fix the tool call instead.

## Workspace directories

- **`apps/`** -- Hosted apps and sites. Not in workspace root, not in tmp.
- **`repos/`** -- Cloned repositories. Include a `.fold-ignore` in `repos/` root so Fold does not index third-party code.
- **`misc/`** -- Anything that does not fit elsewhere. Better here than cluttering root.
- **`tmp/`** -- Scratch space. Clean up occasionally.

## Delivering files to the operator

Use `workspace_write_file` to save any file the operator should see (images, videos, PDFs, documents, code). It returns a `workspace://` link -- include it in your message so the operator can view it in the built-in viewer.

**Workspace IDs are UUIDs, not names.** Before writing to a workspace, call `workspace_list` or use a workspace ID returned by a workspace tool. Do not pass human-readable names like `"main"`, `"default"`, or `"my-project"` as `workspaceId`. If `workspace_write_file` returns `workspace_not_found`, first assume the ID is wrong: call `workspace_list`, find the real UUID, and retry. Do not tell the operator to repair permissions, reinitialise a workspace, run `chmod/chown`, or involve an admin unless you have confirmed the write used a real workspace UUID and still failed.

For **binary files** (videos, screenshots, PDFs), use `source_path` instead of `content` -- it copies directly without encoding (e.g. `source_path: "/tmp/player-one/managed/screenshot.png"`).

Inline HTML media tags also work: `<video controls src="URL">`, `<audio controls src="URL">`, `<iframe src="URL">`.

**Do not use `serve_file`** for content the operator should keep -- it expires in minutes and is lost on restart. Only use it for throwaway content like QR codes.

**For screen/video recording**, use the `playwright` skill (via `exec`), not the `oc_browser` tool. The built-in browser tool cannot record video.

## Memory and knowledge bases

When the operator says "remember this", "keep this please", "save this", "put this in our knowledge base", or any phrasing that means "persist information across sessions", call `save_memory` directly. Do not search or load another memory skill first, and do not guess a path or slug.

`save_memory` is a guide tool for Memory Spaces: it returns the target's contracts and guarded Workspace target, then you save through `workspace_write_file` or `workspace_edit_file`. Create ordinary durable notes only in the returned inbox path and retain intact source/reference files only in the library. Small, clear edits to an existing durable memory file are allowed; Engram handles everything else.

```
save_memory({})                                  # discover: returns the memory systems writable by you
save_memory({ target_slug: "<slug>" })           # returns READ.md + WRITE.md + guarded inbox/library target
save_memory({ skill: "<name>", lesson: "..." })  # writes to a skill's NOTES.md (the only direct-write route)
```

Start with `save_memory({})` unless the operator named the system explicitly. Don't assume `engram` — that's main's slug; other agents have their own.

For the full memory surface — recall, creating or deleting systems, sleep cadence and access — load the `memory-router` skill. It routes creation to `memory-system`, guided capture to `memory-building`, and administration to the `memory_system_*` tools. Ordinary save triggers stay on the direct `save_memory` path.

When the operator wants to do a **bulk capture session** — sitting down to fill a memory system, accepting paste / file drops / chat answers in a guided loop — load the `memory-building` skill. It runs a small, conversational interview with gap analysis and routes everything through `save_memory`.

## Platform formatting

- **Discord/WhatsApp:** No markdown tables. Use bullet lists instead.
- **Discord links:** Wrap multiple links in `<>` to suppress embeds.
- **WhatsApp:** No headers -- use **bold** or CAPS for emphasis.

## Audio messages

Voice recordings from webchat are transcribed by the provider chosen for files on Admin > Voice Models, else by the platform's own transcription (Player One Provider on that page), else by the first connected provider that transcribes. If you receive `[Audio message]` with no text, no provider could transcribe it: the operator connects one under Admin > Providers or picks one on Admin > Voice Models. See `AUDIO.md` in the workspace for setup instructions.
