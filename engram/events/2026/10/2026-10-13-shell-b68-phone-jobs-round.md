> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# B68: a phone gets the running-jobs count back, on a round jobs item (2026-10-13)

Operator: "yes" to giving phones the running-jobs count back, after B67 moved the count from the resources badge into the jobs segment and so left phones without it (the pill is left out on a phone and the jobs segment had no round form). Recorded in full as B68 in an internal plan carries a pointer to it.

## What was built

- The jobs widget in `ui/src/components/shell/corner-items.tsx` declares `renderRound`, so `ShellCorner` shows it in the phone's round row, after provider status and resources and before the icon widgets, in the stored order.
- `JobsRound` in `ui/src/components/shell/corner-segments.tsx`: a 32px `.shell-float` circle holding the briefcase, with `ActiveJobsCount` (unchanged) as a badge in an absolute wrapper at `-right-[3px] -top-[3px]`, where the mock's `.badge` sits on the bell. The ring's outer edge is 1.5px beyond the pill, so it reaches 4.5px past the circle and stays inside the row's 8px gap (measured live: circle 234 to 266, pill 253 to 269, ring 251.5 to 270.5 at 390px).
- The whole circle is one button: `aria-label` "3 active jobs" ("1 active job"), `title` "Active jobs", opens `ACTIVE_JOBS_ROUTE` (`/jobs/view/active?scope=all`). No nested button for the badge.
- Exact count, as the segment shows it ("9+" would be no narrower than two digits, and the digits then match the name).
- Shown only while jobs run (the widget is already `whenActive`, B43); the ring is not drawn at zero and stands still under reduced motion (B50).

## Choices the agents made (not the operator's words)

- The removed resources badge's 20px size and its -4px / -6px offsets inside a 32px hit area of its own (5160e3aec) were not reused. The whole circle is the control, so the badge needs no hit area, and the mock's `.badge` (16px at -3px, the size the bell's badge already is) is the shell's contract (B32).
- The bell-only corner takes no round forms on any screen. Away from chat and beside tabs the corner is the bell alone on a phone and on a desktop (B33, an internal plan the operator's), so the jobs circle stays out of it. The ask was about phones; adding a circle beside the bell would need the operator's word.
- The phone lane's lean rule (B48, `usePhoneLaneCornerLean`) is unchanged: where an open chat's controls need the room, the corner keeps the bell and the chevron and the jobs circle goes with the other round items. The circle widens the full corner by 40px, so lean can trigger on narrower chats than before.

## ClearType

The digits stay plain flow content in `ActiveJobsCount`, in the base layer beneath the turning ring (B67's reason: lifted to `z-[1]` above the ring, Chrome gives them a non-opaque layer of their own and draws them greyscale). In `JobsRound`, nothing paints after the badge: `ShellTouchReach` (display: block on coarse pointers) comes before it in the DOM, so no empty layer is stacked over the ring. The test pins that order.

## Tests

`ui/src/test/shell-corner.test.tsx`: the phone assertion now expects the jobs circle (providers, resources, round-jobs, notes, bell, chevron); new tests pin the circle's surface, glyph, badge placement, exact count, accessible name, the paint order, the press; "1 active job" and the circle leaving at zero with the layout untouched; no circle in the bell-only corner on a phone or desktop, away from chat and beside tabs; and the desktop's full corner keeps the segment alone. The registry test pins that providers, resources and jobs are the only built-ins with a round form. `ui/src/test/header-geometry.test.tsx` pins `"shell-float w-8",` in `corner-segments.tsx` with the other round items.

## Live check (2026-10-13, dev server on <local-vite> proxied to dev-host)

Headless Chrome, read-only, with `job.stats` stubbed through Playwright's `routeWebSocket` (the real `runsActive` was 0). At 390x844 on `/` with 3 jobs, the row reads provider status, resources, "3 active jobs", notes, the bell and the chevron, 8px apart; the corner did not lean; the ring's animation is `spin-glow-turn 2.5s running`, and `none` under reduced motion; the badge's fill is the opaque primary (rgb 37 36 34 in light); the touch reach is a 44px block on a touch screen and the badge is the circle's last child; a press lands on `/jobs/view/active?scope=all`. At 0 jobs the circle is absent. At 1440 on `/dashboard` with 3 jobs the corner is the bell alone. Headless Chrome draws no subpixel text, so ClearType was not measured; the paint order is pinned by the unit test. Probe and shots: `.local/shell-shots/jobs-round/` (gitignored), `shots.mjs` and `followup.mjs`.

## Docs updated

`runtime/assets/skill-data/ui-header/SKILL.md` (phone paragraph and the Jobs line; skills index rebuilt), `dev-skills/ui-responsive/SKILL.md`, `dev-skills/ui-design/SKILL.md`, and an internal note.

## Current retrieval

- [UI shell rework rulings](../../../concepts/decisions/ui-shell-rework-rulings.md)
- an internal note
