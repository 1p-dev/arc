# A page's first header row ends clear of the whole status corner, and Trash's Delete everything moved under the title (UI lane, 2026-11-17)

Frank (dev-host screenshot): "delete everything is hidden behind the icons.. it should be under the left title 'trash'". Cause: the corner away from chat has been the search button and the bell since B75 (2026-10-27), 84px from the page column's edge (`--shell-corner-w`, inset included), while `--page-gutter` (56px from 640px) was sized for the bell alone (44px + 12). Whatever a page put at the end of its first header row stood 28px under the search button.

## What was built

- `--page-gutter-end` in `ui/src/index.css`: the gutter everywhere; inside `[data-page-shell-sticky-header]` and `[data-first-header-row]` it is `max(var(--page-gutter), calc(var(--shell-corner-w, 0px) + 0.75rem))`. `ResponsiveTabHeader` (`pl-[var(--page-gutter)] pr-[var(--page-gutter-end)]`), PageShell's own sticky wrapper and Trash's row read it as padding on the strip itself (a padding on the sticky wrapper would cut the strip's card and border short of the edge, which the old test already warned about). A tab header's actions collapse at their measured collision, so they give way to the wider gutter with no change. The corner writes nothing on a phone (PhoneCorner), so there it is the gutter.
- PageShell's `pageHeader` slot starts 40px down from md up when there is no sticky band (`md:pt-10`): the corner's band is 5px + 32px, and a title block with actions (Active agents' Refresh, Contacts' filter and Add contact) at a smaller top padding stood beside the icons. Contacts moved its title block into that slot to take it.
- The job's Team tab draws the sticky strip outside PageShell, so it carries `data-first-header-row`.
- Trash: Delete everything is a row under the title line, left, red, icon on the title's left edge; it scrolls away (the sticky row holds the title and the selection actions only) and keeps its height while chats are selected, so choosing one never moves the list. The title line is `--subtab-height` tall so the icons centre on it.

## Found by measuring, not reading

`ui/dev-cards/gallery-header-clearance.html` renders the REAL pages under the real Layout and corner over the shell galleries' stand-in gateway (plus Trash's list); `gallery-header-clearance.shoot.mjs probe` lists, for each page at 768, 900, 1024, 1280 and 1440, every control or text under a corner button (`ui/e2e/header-clearance-probe.mjs`, shared with `ui/e2e/header-clears-corner.spec.ts`). Before: Trash (Delete everything, and the selection actions), Agents (the kebab), Active agents (Refresh from 900), Contacts (the filter from 1280). A page whose actions render only with data (Jobs, Teams, Flows, Scheduled) shows none in the stand-in, so they are covered by the shared mechanism, not by a measurement. Memories does not render over the stand-in gateway (`reading 'find'`).

## Gotchas

- A custom property defined in `:root` with `var(--shell-corner-w)` resolves at `:root`, where the corner has not written it, so `--page-gutter-end` is defined on the band elements, below the column that holds `--shell-corner-w`.
- Runner shots: the `SHOTS_B64_BEGIN` marker also appears in the echoed command at the top of the log; unpack from the LAST one (`s.rindex`).

## Agent equivalent (AGENTS.md, 2026-11-17)

Emptying the Trash has none. An agent can restore one exact chat (`oc_sessions_restore_from_trash`) and permanently delete one exact key (`oc_sessions_delete`, `mode: "permanent"`, or up to 100 in `oc_sessions_batch`), but nothing lists the Trash (`trash.list` is called by the UI only) and nothing purges a project's Trash, a selection or all of it. The ui-trash skill already says its coverage is partial. Not a stated security boundary: no ruling names it operator-only, and permanent delete by exact key is already agent-reachable after the operator's explicit confirmation, so withholding the bulk form buys no safety. For the operator to decide whether a destructive permanent bulk delete is nevertheless one. If not: a deferred Trash tool with a list action and a scoped purge that takes the operator's confirmation and the count it was shown, refusing on a mismatch.
