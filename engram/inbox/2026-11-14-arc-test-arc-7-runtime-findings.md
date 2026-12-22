# Test arc 7's runtime findings: the promise guard leaves a hand-back alone, exec refuses NUL bytes in a sentence, the Prompt tab says "first call" (2026-11-14)

Task: an internal plan. The run report is the untracked `.local/arc-build/arc-run-7.md` in the main checkout (test arc 7, dev host, 2026-11-11). Four findings; one was already fixed.

## The promise guard rewrote a question to the operator

**What happened.** The main chat set up `arc-run-7` (folder, git, top team, plan, draft directive) in one `exec`, wrote a status line and a `waiting` journal entry, and asked the operator to confirm its staffing. The reply reached the operator as "I have not started a background task or worker, so this work will stop after this response. I need to start and verify one before you can leave it unattended. No web research is planned. Before I start the team, please confirm the staffing: ...". Gateway log: `unattended-promise-guard: corrected unbacked background claim` at 10:50:29Z, the second the run ended.

**Why.** The replaced sentence is lost (the guard rewrites before the row is written), but only one shape fits: a start report, a first-person "set up" or "created" with a mechanism word, in a session with nothing below it. "I've set up arc-run-7 ..." matches, because `BACKGROUND_MECHANISM` finds `\brun\b` inside the label `arc-run-7`. That is the start-report noise `2026-11-11-promise-guard-start-reports-and-write-notice.md` left open. Note the staffing reply did not end with "?": it asked with "please confirm ...", then closed on a statement. The arc-smoke-4 report the guard rewrote on 2026-11-11 did end with a question ("Want me to close its team properly, or leave it as it is for you to inspect?").

**The rule now** (`runtime/src/gateway/player-one-registrations/unattended-promise-guard.ts`, reading in `unattended-promise-hand-back.ts`): the guard leaves a reply alone when the session waits on someone's answer:

- its latest `journal` write in this turn recorded status `waiting` (read from `after_tool_call`; a write that threw or answered `details.status: "error"` does not count; a later write with another status ends it; a new operator turn clears it; it lapses after six hours like the guard's other records, since a system entry cannot clear it);
- or the reply ends by asking: its last non-blank line ends with a question mark, or a closing list (items and their indented wrapped lines) hangs from a line that does. Closing quotes, brackets (Latin, German, CJK), Markdown emphasis, "!" and emoji may follow the mark. A Markdown heading is never a question. The marks: `?`, full-width, small and vertical CJK forms, Arabic `؟`, Greek U+037E, Armenian, Ethiopic, reversed mark and interrobangs. Greek typed with the ASCII semicolon is not read; the guard's own patterns are English, so a Greek reply never reaches a correction anyway.

**What it gives up.** A false promise in a reply that asks, and in a session waiting on a worker rather than the operator, stands as written. The state-based replacement decides those (an internal plan `promise-guard-state-based-replacement.md`, waiting on Frank's three questions).

**Gotchas.**
- The ending is read a character at a time from the end, not with a `[...]+$` regex: that backtracks quadratically on a long run of spaces mid-line, and this runs on every assistant message.
- The interrobangs U+2047 to U+2049 are `\p{Extended_Pictographic}`, so the emoji-stripping walk stops at a question mark before it tests the closing set.
- The journal tool's name is typed in the guard, not imported: `agents/tools/journal-tool.ts` opens the journal's database, and the guard's import graph is kept small.
- The arc-smoke-4 replay tests now use the report less its closing question, since the question alone keeps the guard off; one test pins that the full reply is left alone even held against the turn alone.

## exec and NUL bytes

A model used NUL bytes as placeholders in a heredoc; Node refused the spawn with "The argument 'args[1]' must be a string without null bytes". `exec` now refuses first, before any host is resolved (`runtime/src/agents/bash-tools.exec-nul-bytes.ts`, called right after the empty-command check in `bash-tools.exec.ts`): a `ToolInputError` naming the field (command, workdir, shell, outputFile, or `env <NAME>` when the name is ordinary), never the value. For the command it says to produce the byte with `printf '\0'`. Tests: `bash-tools.exec.options-validation.test.ts`.

## The pins finding was already fixed

`4e54d88dee` (2026-11-11, in v4.0.25 and later): a pin no longer re-sends a skill the chat holds. Arc runs 8 and 9 on dev-host saw pinned `arc-manager` and `arc-common` once in the prompt captures, but in both the main chat never loaded them by hand, so the arc-7 shape (pinned at entry 19, then `skills_load` at 25) is still to be seen live.

## The Prompt tab's figure

The tab (Agents > agent > Advanced > Prompt) is a dry run of a new web chat's first call (`prompt-config.assemble`), so it cannot show a chat's growth: arc 7's main chat went from 20,482 to 164,989 tokens a call while the tab read 22,409 at the start and the end. The labels said "per call". They now say "size of a first call", "tokens on a first call", the count "tokens on a first call", and the hint says every later call carries the conversation and a chat's own figure is on its replies (the reply footer). Test: `ui/src/components/PromptTab.assembly.test.tsx`.
