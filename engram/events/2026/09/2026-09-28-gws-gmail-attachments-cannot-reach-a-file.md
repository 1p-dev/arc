> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Gmail attachments cannot reach a file through the connected gws (2026-09-28)

Lane `{gws}` for `{a80}`. Filed #883 (Bug). Branch `lane/gws-attachments`: `82a1e7933` (exec notice), `89880bec9` (skills).

## The report

An agent asked to read a PDF attached to a Gmail message said afterwards: "`gws ... attachments get -o <file>` emitted encoded content but did not leave the requested file; verify the file exists before claiming to have inspected it."

## What the transcript showed (structure only)

- The call: `gws gmail users messages attachments get --params '{"userId":"me","messageId":…,"id":…}' -o <name>.json`, with `connectionRef`, `workdir: /tmp` and `yieldMs: 10000`.
- The result: `status: completed`, exit 0, about 1 s. The output was 200,109 characters over 4 lines:
  - line 1 was the exec workspace notice, "Written to /tmp, not the project workspace (…)";
  - lines 2 to 4 were the TAIL of a pretty-printed JSON body: the end of the base64url `data`, then `"size": <6 digits>`, then `}`.
- `details.aggregated` was 199,999 characters, which is `DEFAULT_MAX_OUTPUT` with the tail kept.
- The follow-up: a plain `ls -lh`, `file` and `head -c 60` on the `/tmp` paths, run in the project workspace cwd. All three said "No such file or directory", exit 1.
- A third probe (`pwd; ls …; command -v pdftotext`) went to `approval-pending` under the allowlist mode and never ran.
- `chat.history.page` replaces a result this large with `[chat.history omitted: message too large]`. To see its shape, read the transcript on the host with a script that prints only lengths, keys and redacted words. The probe scripts are in `.local/probes/gws-attachments/`: `probe.mjs` for the history, and `remote-structure.py` and `remote-lines.py` for the transcript.

## Cause

1. Gmail `users.messages.attachments.get` answers `MessagePartBody` JSON, `{size, data}`, with `data` in base64url. Its discovery entry has no `supportsMediaDownload`.
2. gws (0.22.5, the version installed on the host, and upstream `main`) writes `-o` only in `handle_binary_response`. A JSON content type goes to `handle_json_response`, which prints and never reads the output path. So `-o` is silently ignored with exit 0. gws also refuses an `-o` path outside the cwd (`validate_safe_file_path`). gws has no helper that saves an attachment; `fetch_attachment_data` is internal to `+forward`.
3. The connected exec path allows exactly one direct gws command. `parseGoogleWorkspaceApiCommand` rejects a pipe or a redirect, because `>` is in `DISALLOWED_PIPELINE_TOKENS`. The only way out is the tool result, capped at 200,000 characters with the tail kept. So no attachment of real size can reach a file.
4. It was made worse by `workspaceWriteNotice`. For every exec whose cwd was outside the project workspace it said "Written to <dir>", even when the command wrote nothing. That told the agent a write had happened.

It was not the exec cwd. `workdir: /tmp` was honoured (`details.cwd` was `/tmp`), and the agent checked `/tmp`.

## Fixed on the lane

- `workspaceWriteNotice` takes `action: "wrote" | "ran"`. exec passes `ran`, so its result says "Ran in <dir>, not the project workspace (…). To run in the project workspace, omit workdir." The file tools keep "Written to".
  - Test that bit: `bash-tools.exec.project-workspace.test.ts` "says the command ran in the agent workspace and not the project one".
  - Regression test: "never tells a command that wrote nothing that something was written" (`true` with an outside workdir).
  - Mutation checked: with `action: "ran"` removed, both fail.
- Skills:
  - `gws-shared`: `-o` applies only to media responses, and exit 0 is not proof that a file exists. The path must be inside the working directory. Check a file with `ls -l` and `file` before reading or describing it.
  - `gws-gmail` gains an Attachments section: the file cannot be saved through gws yet. Name attachments from `messages.get` with `format: full`, and ask the operator to add the file to the chat.
  - The router lists attachments under `gws-gmail`.

## Built: exec `outputFile` (`2a179cc97`, coordinator ruling: option A)

`{a80}` ruled for option A: an exec field.

**What it does.** `exec({ command, connectionRef?, outputFile: "attachments/x.json" })` writes the command's whole stdout to the file, byte for byte. The tool result shows one line in its place: `[stdout saved to <path>: N bytes, not shown here. It begins: …]`, or "It is binary data". stderr is still shown. `details.outputFile` is `{ path, bytes }`.

**How it is built.**
- The runtime writes the stdout it receives from the child. For a Vault-backed command that is the `player-one-vault` launcher's stdout, so the file gets exactly the stream inline output gets, and nothing inside the launcher writes it.
- Note: in `use` mode (the connection path) the launcher does not rewrite output at all. The Go `runCompatibilityUse` hands its stdout fd to the child, and the child only ever holds a marker token. The scrubbing (redaction) is on the `exec`/`file` ref helpers.
- The raw bytes come through a new supervisor hook, `onStdoutBytes`, served by the child adapter; the PTY adapter has none.
  - Why not the existing hook: `onStdout` decodes each chunk with `toString()`, which replaces invalid UTF-8 and can split a multibyte character across chunks.

**Rules.**
- A relative path is taken from the workdir.
- The resolved path, links included, must be inside the project workspace or the agent's own workspace, checked by `resolveExecOutputFile` in `runtime/src/agents/bash-tools.exec-output-file.ts`.
- It is refused before approval or spawn when it is outside those workspaces, when an existing link sits at the path, and when combined with pty, vaultImport or host=node.
- The approved-run path in `bash-tools.exec-host-gateway.ts` carries it too. A command whose spawn fails leaves no file.

**Tests.**
- `bash-tools.exec.output-file.test.ts`.
- The new connected case in `bash-tools.exec.vault-runtime.test.ts`: a stand-in launcher scrubs a marker, the file equals the scrubbed stream, and inline output is scrubbed the same way.
- That file's `infra/exec-runtime.js` mock now spreads the real module, so `renderExecArgv` exists.

**Mutation checks, all bit.**
- A redirect inside the launched shell, which is option B's raw bypass, leaves the marker in the file.
- With no containment check, four refusal tests fail.
- With stdout kept inline, the three size tests fail.

**Skill.**
- `gws-gmail` Attachments: fetch with `outputFile` into `.json`, then decode with `python3 -c 'import base64,json,sys; d=json.load(open(sys.argv[1]))["data"]; open(sys.argv[2],"wb").write(base64.urlsafe_b64decode(d+"="*(-len(d)%4)))' in.json out.pdf`. This is padding-safe; it was checked on padded and unpadded data. Then run `ls -l` (the size should equal `size`) and `file`, or `pdfinfo` for a PDF.
- The tenant image's apt list shows python3 and poppler-utils, but no explicit `file` package.

**Still open.** A live check on dev-host with a real attachment, existence and size only; `{a80}` is running it. Option C, upstream gws writing JSON to `-o`, was not filed.

## Current retrieval

- an internal note
- an internal note
