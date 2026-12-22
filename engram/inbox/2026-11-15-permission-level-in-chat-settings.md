---
date: 2026-11-15
kind: decision
tags: [chat-settings, all-chats, security, permissions, permission-mode, site-default, set-for-all-agents, notifications-panel, operator-inbox, yolo, everything]
topic: The permission level moved from the notifications panel into Chat settings › All chats › Security, per agent, with Set for all agents
---

# The permission level in Chat settings (2026-11-15)

Frank's words, in order: "can you add permissions thing to chat settings (all sites) in the modal we made - that's the security level thing that allows us to go YOLO mode etc"; "and remove it from notifications panel"; "in the modal you can have a setting for the current agent (with switch to set it for all agents, with a warning/confirm)"; "Display/Messages/Security".

## What changed

- **All chats is Display, Messages, Security** (`ui/src/components/chat-settings/all-chats/all-chats-section.ts`, address `?settings=all/security`). The warning before sending a key moved from Messages to Security.
- **Permissions for <agent>** (`ChatAgentPermissions.tsx`): the chat's agent (from the session key, `agentIdFromSessionKey`), titled with its name, with one line saying it applies to all of that agent's chats, which is why it sits under All chats and not This chat. It draws `components/permissions/PermissionModeTiles.tsx`, the control taken out of `AgentPermissionsTab` so the agent page and the modal draw one component; `described` puts each level's one line in its tile. Storage is unchanged: `useAgentPermissions` over `exec.approvals.get` and `exec.approvals.set` (the hook now also returns the raw `file`). Choosing a level gives the agent its own mode at once, with no question, exactly as the agent page does. An agent the levels do not govern (sandboxed, shared, passthrough, undescribed: `agentPermissionSurface`) gets its sentence and no control.
- **Set for all agents** (a switch, off each time the page opens): the next choice opens `AllAgentsModeConfirm` with the count and names of the agents whose level changes, the level's line, "agents made later start on it too", "blocked programs stay blocked" when any are, and who is left as they are and why. Everything adds a red notice and a red button (an operator choice, ui-design). Yes writes one edit from `all-agents-mode.ts`: the site default becomes the level and every governed agent drops its own mode, so all follow the one default. Cancel writes nothing. No new RPC or runtime concept: the approvals file is written whole, so one `exec.approvals.set` is the bulk write.
- **The notifications panel** (`OperatorInbox.tsx`) lost its Permissions section: the Site default select, its confirmation and Manage. `operator-inbox-exec-approval.test.tsx` now pins that the panel has none and reads no approvals file.
- **No per-chat level exists**, and none was invented: the runtime resolves a mode per agent, then the site default (`resolveExecPermissionMode`). This chat has no Permissions page.

## Why the site default, not each agent's own

Setting each agent's own mode would leave agents made later on the old default and leave the operator with N own settings to undo. Making the level the default and clearing the overrides means every governed agent, and every new one, reads the one setting, and a later change of the default on any agent's Permissions page still reaches them all.

## Verification

Runner runner-a and build-host, sha 3d383a2401 before rebase: UI typecheck, eslint on the changed files, 19 UI test files (329 tests, then the two fixed files again), the `chat-settings-layout.spec.ts` Playwright spec (11 passed). Gallery: `ui/dev-cards/gallery-chat-settings-security.shoot.mjs` with `gallery-chat-settings-permissions.ts` (five agents: Dev-host on the default, Nova own Conservative, Rex own Everything with ssh blocked, Scout sandboxed, Far shared). The gallery's many "500" console lines are vite's `/api` proxy with no runtime behind it, not the page.
