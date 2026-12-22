> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Browser press takes key aliases; every tab not found lists the open tabs

**Date:** 2026-10-08
**Area:** runtime, `runtime/src/browser/key-names.ts`, `pw-tools-core.interactions.ts`, `chrome-mcp.ts`, `pw-session.ts`, `errors.ts`, `server-context.selection.ts`, `routes/tabs.ts`, `agents/tools/browser-tool.ts`, `agents/tools/browser-tool.actions.ts`
**Commits:** `7be6a8268`, `acaab8e0d` on `lane/browser-tool-fixes` (lane file an internal plan)

## Symptoms (dev-host, 2026-10-08 22:47 to 22:53, managed profile)

1. `browser failed: Error: keyboard.press: Unknown key: "ESC"`. Playwright only knows "Escape" and matches key names case-sensitively.
2. `browser failed: tab not found`, bare, twice (22:51:08, 22:51:17), on a snapshot of a tab opened at 22:51:06. The tabs action at 22:51:12 listed that id. A third refusal at 22:53:02 came from tab selection and was already the helpful one (#625).

## Causes

- Keys: nothing mapped what agents write (ESC, Ctrl, Cmd, PgDn) to Playwright's names.
- Tab not found: only `server-context.selection.ts` built the message with the open tabs. The bare one came from `pw-session.ts` `getPageForTargetId`, where Playwright held no page for a target `/json/list` named. Other bare throws: the no-chat selection fallback, the index-based `/tabs/action` close and select, the `claim` action, chrome-mcp's page lookup and page-id parse, and the existing-session act rewrite ("Chrome tab not found (stale targetId?)").

## Fix

- `normalizePressKey` maps the aliases and any casing of a Playwright name, inside chords too, and refuses an unknown key with the nearest spelling before the page is touched. Used by `pressKeyViaPlaywright` and `pressChromeMcpKey`.
- Every tab-not-found carries the open tabs and keeps the `tab not found` prefix callers match on (`session-tab-registry.ts` ignorable close errors, the relay mismatch check, the existing-session stale check). When `/json/list` holds the very id Playwright could not find, the message says the tab is open but the automation connection holds no page for it, and `browser/attach` logs a warning.

## Gotchas

- Playwright's `keyboard.press("Control+<unknown>")` presses Control down, then throws on the unknown key and never releases it: the modifier stays held for the next action on that page. Validate the whole chord before calling `press`.
- Playwright's key names are not exported (`playwright-core` exports only `.`, `./lib/bootstrap`, `./lib/coreBundle`, `./lib/utilsBundle`). The list in `key-names.ts` is a copy, pinned by `key-names.test.ts` reading `USKeyboardLayout` out of the installed `lib/coreBundle.js`.
- Chord splitting must mirror Playwright's: "+" separates only after a key has started, so "Control++" is Control and "+".

## Open

Why Playwright held no page for a tab the browser listed, two and then eleven seconds after it opened. Not reproduced. The next occurrence logs `target <id> is listed by the browser but Playwright holds no page for it (<url>)` under `browser/attach`. A reconnect-and-retry on that branch would fix a stale connection, but it is speculative until the cause is known.

## How the log was read

The gateway's user journal on dev-host for the window, filtered for `tab not found` and `Unknown key`; then the failing calls' arguments by their `toolCallId` with a `grep -o` on the session JSONL (an exact event lookup, not a session read).

## Current retrieval

- an internal note
- an internal note
