---
name: agent-ops
description: Operational guidelines for file editing, config safety, workspace directories, delivering files, and platform formatting. Read when working with files, config, or delivering output.
metadata:
  openclaw:
    emoji: "\U0001F4CB"
    always: false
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
3. **`openclaw.json` is off-limits.** Never read or write `~/.openclaw/openclaw.json` directly. Use the `gateway` tool or `site_admin` tool. If neither supports the change, ask the operator.

### config.patch usage

**Always patch at root level.** Pass the section name as a key inside the `raw` object -- do NOT use `path` with the section's children as `raw`. The `path` param is for reading subsections, not for scoping writes.

```
✅ gateway config.patch raw: {"hooks": {"enabled": true, "token": "..."}}
❌ gateway config.patch path: "hooks" raw: {"enabled": true, "token": "..."}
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

For **binary files** (videos, screenshots, PDFs), use `source_path` instead of `content` -- it copies directly without encoding (e.g. `source_path: "/tmp/screenshot.png"`).

Inline HTML media tags also work: `<video controls src="URL">`, `<audio controls src="URL">`, `<iframe src="URL">`.

**Do not use `serve_file`** for content the operator should keep -- it expires in minutes and is lost on restart. Only use it for throwaway content like QR codes.

**For screen/video recording**, use the `playwright` skill (via `exec`), not the `browser` tool. The built-in browser tool cannot record video.

## Memory and knowledge bases

When the operator says "remember this", "keep this please", "save this", "put this in our knowledge base", or any phrasing that means "persist information across sessions" — **never start by using `write` / `workspace_write_file` / `exec` to drop the content into a folder you guessed at.** Always go through `save_memory` first. The tool checks access, applies the target memory system's filing rules, and writes to the right inbox path if needed. There are many rules to memory, you may inadvertantly break one. Use 'save_memory' first.

Three shapes:

```
save_memory({ content: "<body>", target_slug: "<system-slug>" })   # explicit target
save_memory({ content: "<body>" })                                  # tool returns writable systems, pick one
save_memory({ target_slug: "<system-slug>" })                       # plan only — returns WRITE.md brief
```

If you don't know which memory system to use, call `save_memory` with just `content` — the tool returns the list of memory systems you have write access to, with their purpose + audience. Pick one and call again with `target_slug`.

For deeper guidance on memory systems (creating, deleting, configuring sleep cadence, access editing) load the `memory-system` skill. It's the router for the full memory-system management surface and links to the per-style children (`memory-style-agent-history`, `memory-style-support-kb`, `memory-style-wiki`, etc.). The `agent-memory` skill is the save-side rule on its own — load it whenever a save trigger fires.

When the operator wants to do a **bulk capture session** — sitting down to fill a memory system, accepting paste / file drops / chat answers in a guided loop — load the `memory-building` skill. It runs a small, conversational interview with gap analysis and routes everything through `save_memory`.

## Platform formatting

- **Discord/WhatsApp:** No markdown tables. Use bullet lists instead.
- **Discord links:** Wrap multiple links in `<>` to suppress embeds.
- **WhatsApp:** No headers -- use **bold** or CAPS for emphasis.

## Audio messages

Voice recordings from webchat are transcribed via Groq Whisper. If you receive `[Audio message]` with no text, the Groq API key is not set. See `AUDIO.md` in the workspace for setup instructions.
