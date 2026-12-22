> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# "The side chat lost its controls" was Chrome's debugging bar, not a code change (2026-10-13)

## The report

On 2026-10-13 the side chat (the site-assist panel) appeared to have lost its controls, and a recent UI change was suspected.

## What it was

Chrome's infobar "'Sidekick' started debugging this browser", 56 px tall across the top of the browser window, was cutting off the page. Chrome shows it whenever an extension holds `chrome.debugger.attach` on a tab; the Sidekick browser extension attaches to drive pages (`sidekick` repo, `browser/chromium/src/agent/cdpRelay.ts`). The page's viewport is 56 px shorter while it shows, so the controls were off-screen, not removed. No code had changed.

## Why it lingers

Sidekick keeps the debugger attached for 120 s after its last command: `DEFAULT_IDLE_DETACH_MS = 120_000` in `sidekick/browser/chromium/src/agent/session.ts`. It is deliberately the same two minutes as an "Allow once" lease (`ALLOW_ONCE_LEASE_MS` in `consent.ts`), so the attachment lives exactly as long as the permission that admitted it; detaching sooner made the bar flicker off and on in the middle of a form and invalidated refs. So the bar can stay up for two minutes after an agent was last seen using the browser.

## How to tell next time

- Look for the infobar at the top of the window, or compare `window.innerHeight` with the window's height.
- Close the bar, press Stop in Sidekick, or wait out the two minutes, and check whether the "missing" controls come back before reading code.
- A "lost controls" report on a page Sidekick was driving is this until shown otherwise.

## Current retrieval

- an internal note
- [Site Assist](../../../concepts/projects/site-assist.md)
