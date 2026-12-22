# The agent page takes the site's frame, and the gallery's cards become pictures

**Date:** 2026-11-11. **Decided by the operator** in an interactive UI session, one request at a time while looking at the local Vite build. Shipped as `de90303da8` (gallery), `84149971bf` (skills and docs) and `0dae961c24` (agent page), with `0aaa8a2566` before them (the Chat button on the picture's corner).

## What the operator asked for, in order

1. The Chat button on `/agents/<id>` sat at the right end of the name row (`ml-auto`), under the status corner's bell. First a smaller button beside the name, then, from a screenshot with an arrow, a small round badge on the bottom-right corner of the agent's picture. A sandboxed agent's lock moves to the bottom-left while the button holds that corner.
2. Gallery (`/agents`): "have the agent pictures doing a fill, use a more modern design", "the cards are a bit big too". The picture now fills the top of each card (4:3, `object-cover`, focus 25% from the top), with the name and domain in white on a dark fade at its foot. Two across on a phone, three to five above.
3. The gallery's label for the default agent reads **Main**, at the picture's top left. A white chip there "looks uneven / unbalanced"; it now uses the same dark glass and the same row height as the chat button across from it.
4. An opaque card-tone chat button on the picture was "just a white block"; the operator preferred the dark glass (`bg-black/40`, `border-white/20`, white glyph). It has no `backdrop-blur`: a gallery page would hold one resident blur layer per card (ui-performance).
5. The agent page "seems to be using borders and old style, and the menu and sub menus are differently done". Unify with the site: menu at the top, a submenu under it when needed, the avatar block on the Info tab only. Then "do a full design review based on our dev-skills and do it".
6. While that was under way: remove the Task tab; a new menu for what need not be in Advanced (Permissions, Models, Voice, Memory); Strengths belongs in Info, not Skills; Workspace before Skills, after Info; the Info tab says the agent's name, not "Info"; no separate name beside the back button; the "Its name, picture and emoji are kept on its contact card" line merges with the "Notes about you" line into one (the operator first said to drop the notes half, then to keep it); "Default agent" reads **Main agent**; the `AGENTS.md` tab gets a name people understand, "maybe instructions": **Instructions**.

## What the review found on the old agent page

Against `dev-skills/ui-design`, `ui-surfaces`, `ui-components`, `ui-responsive` and `router-design`:

- No `PageShell`: its own scroll container, `px-6` instead of `--page-gutter` (the cause of the bell covering the Chat button), no page wash.
- A pill tab bar inside a bordered card ("Figma" comment) instead of `ResponsiveTabHeader`; three different hand-made pill strips for the sub-tabs of Advanced, Skills and Info, each sticky inside the content, with filled black and red pills.
- The avatar block on every tab; on Advanced a "compact" header scaled the avatar with `transform: scale(0.35)`, which ui-surfaces forbids for faces.
- Bordered boxes everywhere (`border border-border` cards, the workspace explorer, memory, the make-default box with a brand-tinted border, the tasks list, the skills list and its filter); hand-made modals (`fixed inset-0 bg-black/50`) for delete and "Edit with care"; a hand-made portal popover for tags; hand-made buttons in assorted sizes.
- A rounded `overflow-hidden` box around the instruction file's markdown and the workspace explorer, content of any length (router-design trap).

## The new page

- `PageShell` with `fullBleedHeader`; `stickyHeader` holds the menu (`ResponsiveTabHeader`, `leading` = `PageBackButton`) and, for a tab with sections, a second `ResponsiveTabHeader` on `bg-background` as the submenu. The reference was `pages/FlowDetail.tsx`.
- Menu: the agent's name (the `info` route), Workspace, Skills, Settings, Projects, Advanced (`AGENT_PAGE_TABS`, `agentTabLabel` in `pages/agents/agent-page-subtabs.ts`).
- First tab: `AgentIdentity` as the `pageHeader` (picture with the chat badge, name editor, badges, strengths line, tags); sections Role (`ROLE.md`), Instructions (`AGENTS.md`), Strengths (`AgentStrengthsEditor`).
- Settings (`agent-settings-tabs.ts`): Permissions (default at the bare path), Models, Voice, Memory. Engram (reserved) shows Settings > Models alone; `agentDetailAccess` now says `topTabs: ["Settings"]`, `settingsTabs: ["models"]`.
- Advanced (`agent-advanced-tabs.ts`): Tools (default at the bare path), Prompt, Dangerous.
- Moved addresses: `agentPageLocation` reads `/advanced/permissions|models|voice|memory` as Settings and `/skills/strengths` as Info, and the page rewrites the URL. `/info/agents` still opens Instructions (`infoSectionFromPath` accepts the file name without `.md`). An old `/task` link opens the first tab. `permissionTabPath` (approval cards, the inbox's Manage, the permission request card) now names `/settings/permissions`.
- Remote agents hide Workspace, Skills, Settings and Advanced (`REMOTE_HIDDEN_TABS`).
- Split out of the 2,400-line `AgentDetail.tsx`: `AgentIdentity`, `AvatarEditable`, `EditableName`, `AgentTagsEditor` (now on the shared `Popover`), `AgentStrengthsEditor`, `AgentDeleteDialog` (the shared `Dialog`). The Tasks tab component and its helpers are deleted.
- Two sub-agents restyled the tab components to ui-surfaces in parallel: `AgentPermissionsTab`, `AgentMemoryAccess`, `AgentVoiceEditor`, `PromptTab`, `AgentToolsTab` and its drawer and dialog. Notable: the permission-mode control keeps its Radix `RadioGroup` (tests require it) but is drawn as the provider strip's tile track (B61). The sub-agent first dropped the mode's colour from the chosen tile under ui-surfaces' large-tile rule; asked, the operator said "do what's best", and the chosen tile wears the exec-approvals plan's ring and 10% tint again (`PERMISSION_MODE_TONES[mode].selected`), the tint an opaque `color-mix` with the card and the ring on top of the surface shadow, because the colour says how much the agent may do and Everything should look chosen at a glance. PromptTab is now a stack of surface cards with real `Switch`es and no nested buttons.

## Left open

- No browser on the dev box was signed in to `localhost:3248`, and both browser MCPs could not find Chrome, so nothing was checked in a real browser by the session; the operator looked at each step in Vite. Arc took the commits into its next roll of dev-host, with a headless render of the gallery and the agent page in both themes.
- `Button`, `Switch`, `Input` and `Checkbox` still fade with `disabled:opacity-50`; the fix belongs in `ui/src/components/ui/`.
- The tool chips' sky and amber colours and their translucent dark-mode fills; voice rows are clickable `div`s without keyboard support.
- The gallery keeps two columns on a phone, against ui-responsive's "grids drop to one column on phones": the picture carries the card, and one column made each card a screen tall.
