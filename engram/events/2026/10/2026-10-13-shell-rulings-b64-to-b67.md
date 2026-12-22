> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Shell rulings B64 to B67 (2026-10-13)

The operator's rulings of 2026-10-13 on the shell, recorded in full in an internal plan. Earlier rulings (B1 to B63, 2026-10-12) are in `engram/inbox/2026-10-12-ui-shell-rework-rulings.md`.

## B64. Content may pass under the floating chrome

Operator: "let them overlap, that's acceptable". The desktop chat's scroller starts at the top of the page, so scrolled content comes to rest under the corner, the chat's floating controls or the sidebar icon (the live check found a card's "Open" link under the corner at 1280 with the sidebar pinned). Accepted: no clear band across the top, no narrower column, no compact corner. Only the first message is kept clear, by the transcript's top padding. B64 covers the desktop's full-width chat; the narrow chat beside tabs keeps its band in flow for its centred controls (an internal plan). Planning commits c2754843c and 30a4e9c4f.

## B65. Automations folds into Dashboard

Operator: "instead of having automations as a separate tab, put the active/flows/jobs/scheduled under Dashboard - remove 'automations'", and "active agents under that too". Dashboard is a link and a section: it holds Active (`/automations`), Flows, Jobs, Scheduled and Active Agents, in that order, with their existing icons. Automations goes as a group, label and heading everywhere: the sidebar, the phone's bottom bar (three tabs, Chat, Home and Admin, Home lit across the whole Dashboard section), the search placeholder ("Search Active..."), the Dashboard's cards ("Active" feed column, the Needs attention metric reads "Work") and the assistant's page names. Active Agents leaves Manage, which keeps Agents, Project, Memories, Files and Contacts. The flow-run count moves to the Dashboard row. No route moves: `/automations` keeps its URL and its page reads "Active". The Project page's own Automations tab and the common noun stay. Built in 66daead92 (`MAIN_NAV` in `ui/src/components/nav/nav-tree.ts`). Follow-up the same day, b9a3b9b09 (operator: "when i click dashboard it should auto-open like manage does"): a click on the Dashboard row opens its section as it navigates; it opens and never toggles, and the chevron zone still closes it.

## B66. Branding has no colours

Operator: "we also need to remove the 'branding' of colours (topbar / icons / accent) from admin branding - since it's no longer used anywhere". Admin > Branding keeps name, description, display logo and app icon. The runtime drops `topbarColor`, `accentColor` and `topbarIconColor`; a patch naming them is accepted and ignored; no migration. Built in 0cb1d6b68. Already folded into an internal note (its 2026-10-13 history line); not repeated here.

## B67. The running-jobs count is the jobs segment's value

Operator: "you can remove the rotating job count icon from the resources icon/notification now - as the jobs has its own icon and notifier", then "or move it to the jobs notifier, so it gets re-used there - as the value". The resources control loses its active-jobs badge in both forms (desktop readout and phone round trigger); its look, alert fill and panel are unchanged, and the panel's Jobs row ("3 active") stays. The badge's pill becomes the jobs segment's value: briefcase, a 16px `--primary` pill with 10px semibold digits and the turning `.spin-glow-ring`, then the muted "job"/"jobs". One definition, `ActiveJobsCount` in `ui/src/components/shell/corner-segments.tsx`. Exact count, no 9+ cap. Accessible name "3 active jobs" at every width. The ring turns only while jobs run and stands still under reduced motion. The digits stay in the base paint layer, not lifted to `z-[1]`: above the turning ring Chrome gives them a non-opaque layer of their own and they lose ClearType. A phone shows no running-jobs count in the corner, because the jobs segment has no round form. Built in 5160e3aec.

Quick corrections made at the time: an internal note (B67, the corner) and an internal note (the shell), each with a 2026-10-13 history line; the platform skills `ui-header`, `ui-layout` and `player-one-ui` and the dev-skills `ui-design`, `ui-responsive` and `ui-tokens`.

## Current retrieval

- [UI shell rework rulings](../../../concepts/decisions/ui-shell-rework-rulings.md)
- an internal note
