> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Teammate cards fold long messages behind "Show more" (web chat)

{tcmore}, 2026-10-02, branch `lane/tcmore` (from `lane/rc-283`). Operator request, web UI only.

## What it does

A teammate card (`ui/src/components/chat/TeamChatMessageCard.tsx`, every user of it: incoming and outgoing team-chat cards, inter-session rows, task-completion cards, a paired instance's rows in a shared chat, the embedded historical `sessions_send` reply) shows about five lines of its rendered markdown, a soft fade at the cut and a small "Show more" under the text inside the tinted body. A click opens the whole card at once, with no animation; "Show less" folds it again. A body that runs past the cut by half a line or less is not folded, so the link never reveals a sliver. The display modes (show, compact, hide) are untouched: the card folds wherever its text is drawn. The agent's own replies, operator bubbles, system lines and the steps-only footer rows are unchanged; no runtime, channel or stored-data change.

## Mechanism (`ui/src/components/chat/ShowMoreClamp.tsx`)

- Clamped by rendered height, not characters: the cut is `round(5 x line-height)`, the line height read from the rendered `.prose` (24.375 px on desktop and phone, measured on dev-host; the Sidekick panel sets its own through `--sidekick-leading-body`, which the same reading picks up, not checked live). Folded = `max-height` of the cut (an inline style, because it is measured), `overflow-hidden overflow-clip` (clip so neither focus nor a selection drag can scroll the box; hidden is the fallback for a browser without clip) and a `mask-image` fade over the last 1.25rem. A mask rather than a gradient overlay, because the card's tint is translucent (`bg-muted/60`) and an overlay of the same colour reads as a darker band.
- The children render once and the toggle never re-renders them: opening only lifts the limit. Measured live on dev-host with a zz chat: the long card's markdown was 831 px tall in the deployed UI and 831 px in the lane's UI once opened.
- Measured in `useLayoutEffect` (before paint) and again from a `ResizeObserver` on the content (a new width, a picture that loaded). The content element's own height is its natural one; the limit sits on the box around it, so the observer never loops on the clamp.
- Open state survives a re-render and a remount through `useStableToggle` (`thread/disclosure.tsx`), keyed by the card's time and text.
- Accessibility: the link is a button with `aria-expanded` and `aria-controls`; nothing is removed from the DOM, so a screen reader reads the whole body; keyboard focus moving to an element below the cut (Tab to a link or the code block's copy control) opens the card, while a click on a visible link does not. The copy button keeps copying the card's full text (its own prop).
- "Show less" brings the card's start back into view when it was above the window.

## Not done, on purpose

- Browser find-in-page cannot reveal text under the cut (overflow clip). `hidden="until-found"` does not apply to a partial clamp.
- No fold for the agent's own long replies or operator messages: the request was teammate cards only.

## Live check recipe

dev-host only accepts the dev origin `https://localhost:3248`, which is the shared checkout's Vite, so the lane's Vite ran on 3261 with its own cache and Chromium was launched with `--host-rules=MAP localhost:3248 localhost:3261` (recorded in `dev-skills/testing-live`, Browser probes). Teammate exchange on the player-one-test-harness provider with scripted `teammate send` (pattern from the #809 live check).

## Current retrieval

- an internal note
