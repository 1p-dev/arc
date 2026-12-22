# A step the browser cut off is found again and run again, inside `find` and `steps`

The Sidekick extension marks a password-manager cut-off as `SIDEKICK_REOBSERVE_REQUIRED` with `details: { tabId, cause: "cut-off" }` and retries ref-less requests itself. What it cannot retry is a `type` or `click` by ref, because the ref goes stale when it attaches again and numbers every ref anew.

`runtime/src/agents/tools/browser-tool.locate.cutoff.ts`, wired in `executeLocateAct` (`browser-tool.locate.ts`): a step that named its element in words (`find`) is, on a cut-off (read by code and details in `browser-tool.refusal.ts`, with the tab-id fallback when `cause` is missing), run again after a fresh look and a new locate, up to two more runs, before the agent hears of it. A step by ref is the agent's to renew.

Gates, as in the goal loop and never blind:

- A `click` may have landed before the cut-off, so it is run again only when the page's structure is unchanged since it was located (compared with every ref, focus mark and field content left out, because the re-attach renumbers refs and typing fills fields), the secret-field check passes (a field typed by this call is told by its line, not its ref, since the ref changed), and the commit question, which needs a decision model, says it does not commit. No answer, a chat model, or no decision model is a stop.
- A plain `type` or `select` is idempotent and needs neither gate.
- A `type` with `submit` (presses Enter) and a `slowly` type are never run again: the first may have submitted, the second would add to what landed.
- After a cut-off the stale-element retry is not taken, because its plain look bypasses these gates.
- A failed re-find or a gate stop keeps the original failure in the step result, with a line saying why it was not run again; a third cut-off says so too. The step's report carries `retriedAfterCutOff`.

The gates are shared with the covered-click dismissal in `browser-tool.locate.gates.ts`.

Also in this round: `toAIFriendlyError(error, selector, { box, viewport })` in the vendored `pw-tools-core.shared.ts` tells a skip link clipped to a pixel or moved off screen (hidden: choose another element) from a real overlay (`[covered]`) by the element's box, which the click path reads on its error path (`pw-tools-core.friendly-error.ts`). With no box it is never `[covered]`. An element outside the viewport reads "cannot be reached where it is", with no advice to scroll, because Playwright already scrolled.
