# Sidebar highlights the active chat; New-chat nav fixed (2026-07-02)

**Feature.** The left sidebar's chat list (`SidebarRecentChats` in
`ui/src/components/Sidebar.tsx`) now highlights the open chat's row, in both
the pinned and day-grouped lists. Commits 482a1a8d, 2b1a2bab, 5000360d,
e9d38139.

**Mechanics.**
- Active = `activeSession.key` from `SessionContext` matches the row's
  `s.key`, compared lowercased (deep-linked URLs can differ in case from the
  index). Gated to chat-surface paths (`/`, `/chat`, `/chat/*`) because
  `activeSession` lingers in context after navigating to other pages — without
  the gate the highlight would persist on /settings etc., mismatching the
  path-based nav actives. Row gets `aria-current="page"`.
- **Operator design decisions (iterated live, preserve these):**
  - No bold on the selected title (asked for, then explicitly retracted).
  - No rounding on the RIGHT side of the row highlight — rows are
    `rounded-l-full`: the highlight runs flush to the sidebar's right edge, so
    a right-rounded pill "makes no sense". The "…" trigger dropped its
    `rounded-r-full` to match.
  - Selected row uses the SAME colour as a selected nav menu item:
    `bg-sidebar-primary` + `text-sidebar-primary-foreground`,
    `hover:bg-sidebar-primary/90`. First attempt used `bg-sidebar-accent`
    (hover colour) — operator wanted the stronger nav-select treatment.
  - Row icon (Pin / MessageSquare) renders SOLID white when selected:
    `text-sidebar-primary-foreground fill-current` (fill-current is the
    codebase idiom, cf. Layout.tsx pin). Unselected stays outlined
    `text-brand-icon`. Intermediate `fill-primary` (solid primary on accent bg)
    was superseded.
  - On the dark active row the "…" trigger's fade gradient goes
    `to-sidebar-primary` (not the light accent — looked like a smudge), its
    hover chip becomes `bg-white/20` instead of solid white (a white chip would
    hide the now-white icon), and the busy spinner goes
    `text-sidebar-primary-foreground/80`.

**"New chat" nav false-positive (commit 5000360d).** The nav item treated
every `/chat/*` path as active, so it stayed selected while viewing a session.
Fixed by mirroring Index.tsx's splat disambiguation (~line 854): a session
path is `agent/<id>/aa/<uuid>` — ≥3 segments, first segment `agent`; bare
`/chat` and single-segment `/chat/<agent-id>` are still NEW chats (operator
explicitly confirmed `/chat/wanda` must count as New chat). That structural
rule now has a second consumer in Sidebar.tsx (`isNewChatActive`) — if the
session-key/URL shape ever changes, update both.

**Menu collapse on chat select (same commit).** Opening a chat from the list
collapses any expanded nav menu section. Implemented as a shared
`collapseMenus` helper in the main Sidebar (setOpenMenu(null) + clear
`aa:openMenu` localStorage + setAdvancedSubOpen(false)), reused by standalone
nav-item clicks and passed as `onNavigate` to the desktop
`<SidebarRecentChats>`. **Reusable bit:** `onNavigate` is the generic "a chat
was opened" hook on SidebarRecentChats — mobile's MobileMenuSheet already
passes its drawer-close there; desktop now passes menu-collapse.

**Verification.** `npm run typecheck` (tsc -b) + eslint on the file, LF
checked. Not driven in the live app.
