# A text the tool types on somebody's computer must not go through readStringParam's default

Found 2026-09-17 in the live proof of find-by-name on the operator's PC.

`readStringParam` in `runtime/src/agents/tools/common.ts` trims by default (`trim = true`). That is right for a window title, an element token or a key name, and wrong for text that is typed as it stands: `input_type` with `text: " twice"` reached the companion as `"twice"`, and Notepad read "find prooftwice". The inner spaces survived, only the edges went, which is the signature of a trim upstream of the wire.

Fixed in `nodes-tool.ts` by reading `text` with `{ trim: false }`, with a test in `nodes-tool.control.test.ts` ("types the spaces at the edges of the text"). `typeParams` still refuses an empty text.

Rule for the next such parameter: anything the tool sends to be typed, written or displayed verbatim (typed text, file contents, a reply body) reads with `trim: false`; anything that names something (title, token, key, path) keeps the default.

Second finding from the same proof, in the same files: `sidekickControlFailureText` now takes `foreground`, so a `SIDEKICK_BACKGROUND_UNAVAILABLE` on a request that already asked for the foreground no longer says "retry with foreground: true". A refusal reaches the tool on two paths and both had to learn it: `invokeSidekickCommand` derives the flag from the outgoing `background: false` for a payload refusal, and the tool's outer `catch` derives it from the `foreground` parameter for a refusal thrown as a gateway error, which is the path the live companion actually takes (the first fix passed its test and changed nothing on dev-host, because the test exercised only the payload path). Never for a drag, which is foreground by construction. The companion-side cause is written up in the Sidekick repository's `engram/inbox/2026-09-17-foreground-hotkey-on-a-xaml-host.md`.

## Current retrieval

an internal note.
