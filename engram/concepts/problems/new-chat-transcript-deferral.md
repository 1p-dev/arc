---
created: 2026-08-21
updated: 2026-08-21
---
# A new chat's transcript did not exist until its first assistant reply

Issues #516 and #481. Root cause behind every stuck-"delivering" report of 19 to 21 August 2026, found after two days of downstream patches. Fixed in `9b501c272`, shipped in v0.3.166.

## The mechanism

pi's `SessionManager._persist` (pinned pi-coding-agent 0.82) writes nothing to disk for a new session until the first assistant message exists. The header, `model_change`, `thinking_level_change`, custom rows and the user's own message all sit in `fileEntries` with `flushed=false`, and are written in one exclusive create when the first assistant entry is appended.

Player One already knew this in the abstract: `prepareSessionManagerForRun` has a comment about it, `preserveExistingUnansweredBranch` works around it for injected user-only files, and `flushSessionManagerWithoutAssistant` exists precisely to write user-only trees. **What nobody had joined up is that for an ordinary new chat the file therefore does not exist for the whole first turn.** A tool-calling reply flushes at the first tool call; a plain-text reply only when it finishes.

Three things fail at once in that window:

- `chat.history.page` and the atomic open fail with `transcript_not_found`: the session store entry exists, the file does not.
- The seq tracker cannot prove a one-line disk append, so the live push for the user's row goes out unsequenced and the browser holds it rather than acknowledging it.
- Delta sync deliberately no-ops while the cursor is null and a run is active.

So a reload, a second tab, or any reconcile during the first turn sees an empty chat and a row it cannot retire. The k8s tenant's slow PVC only widened the same window.

## The fix

`prepareSessionManagerForRun` writes the corrected header immediately for a new session, through the same guarded adapter. pi's later appends are then plain one-line appends: same bytes in the same order, written earlier, and pi's first-assistant path no longer reaches its exclusive create, so there is no second header. A double without pi's private writer degrades to the old deferral with one warning.

## The probe that cannot be faked

Before: file missing at +0.4s and +2.7s, present at +7.5s already holding the assistant row. After: open answers a real snapshot in under a second, and at +2.6s the file exists with the user row and **zero** assistant rows.

**The both-checks sample (exists AND assistant count 0) is the one to trust**, because a faster model cannot produce it. The remaining gap, the accept-to-run-start window, is the narrowed #516 and was deliberately not closed; #516 was closed on the operator's order with the untaken remainder and the reopen bar recorded.

## Gotchas for the next transcript investigation

- **The gateway's `[ws] to res` log only records responses that took 50ms or more, plus every error.** Fast successful opens are invisible. A tenant log with no `sessions.messages.open` line reads as "the tab never opened", and it had. The tell: `grep -cE 'res ✓ [a-z._]+ ([0-9]|[1-4][0-9])ms'` returning 0.
- **pi's `getEntries()` does not include the session header.** It is exposed as `getSessionId()` / `getHeader()`. A test asserting one `type: "session"` entry via `getEntries()` fails for the wrong reason.
- The ssh round trip in a probe skews its disk sample about 0.3s earlier than its RPC sample. Read the two columns as slightly different instants.

## Related

- an internal note -- never sample during a cutover.
