> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# UI shell rework: the rulings of 2026-10-12

**Date:** 2026-10-12 **Area:** an internal plan **Type:** decision

The operator reviewed a standalone mock of the desktop shell without a top bar (an internal plan, also published as a private artifact) and ruled on it over one session. The full ordered list is an internal plan; the build plan is an internal plan. Planning is closed, the build has not started.

The rulings that matter most for anyone touching the shell or the tokens:

- The top bar goes; its jobs move to the sidebar's title row, a floating search pill on the new-chat page, and a floating status corner the person composes from a chevron menu. The corner's layout is stored server side through `ui.prefs`.
- The site's neutrals become the exact per-channel midpoint of ChatGPT's and Claude's values in both themes (table in DECISIONS 6). The navy light primary, the cyan dark primary and the indigo default accent are retired; the tenant accent override stays.
- The sidebar is a 52px rail (Chats, Agents, Automations, Manage, Trash, avatar) and a 256px panel. Admin leaves the main menu and lives in the account menu with an "Often used" group (Runtime, Providers, Agent Models, Usage, Resources).
- Hiding takes rail and panel together and leaves only the panel icon at the top left. Peek comes only from hovering that icon with a 250 ms dwell and a 150 ms close grace, and is driven by pointer position on `pointermove`, because the enter and leave version flapped when the sidebar arrived under the pointer.
- No feature changes outside the header: chat internals, the model and effort pickers, pinning, folders, filters, selection mode and drag and drop all stay as they are. On a phone the existing drawer stays.
- Every surface that carries text stays opaque (ClearType), and the existing fonts, sizes, radii and shadow tiers are reused.

The 2026-09-23 floating header-controls panel is moot once there is no header; the design notes from that event are not needed.

## Current retrieval

- [UI shell rework rulings](../../../concepts/decisions/ui-shell-rework-rulings.md)
- an internal note
