---
date: 2026-11-15
kind: decision
tags: [chat-settings, settings-gear, cog, new-chat, new-chat-page, all-chats, this-chat, chat-controls, strip, phone-lane, NewChatControls]
topic: The new chat page has the Chat settings gear alone, where a chat's stands, opening the modal on All chats
---

# The Chat settings gear on the new chat page (2026-11-15)

Frank, through the Arc coordinator: "can we put a settings cog (the one in the chat input) somewhere on the new chat page.. maybe in the same place? just a single icon etc". Built by a UI lane of the Arc coordinator.

## What it is

- **`NewChatControls`** (`ui/src/components/assistant-ui/thread/NewChatControls.tsx`): the gear alone, no Share. `ChatArtifactWorkspace` hands it to Thread as `topLeft` when there is no session key and the chat is not read-only (and not when `hideChatHeaderControls`, so not in the Sidekick panel or the Bootstrap gate). Thread then places it as it places a chat's controls: in the strip beside the input where the thread is 875px or wider (a one-button strip, centred on the input, as a read-only chat's gear-only strip is); on its own `.shell-float` pill at the top left under the line; in the floating lane's middle on a phone.
- **One modal owner.** As in a chat, the gear that owns the modal stays mounted in the dock's target at every width (hidden with the dock in the `menu` placement), and the pill's gear is `ChatSettingsButton ownsModal={false}`: it only opens the modal through the address. The component returns one shape at every width (the pill or nothing, then the strip's portal), so the owning gear keeps its tree position and an open modal survives a width crossing (the browser spec resizes 1024 to 1440 and back with it open). Returning the portal alone in one branch and a fragment in the other would remount it.
- **No chat, so All chats alone.** `ChatSettingsPageProps.sessionKey` is `string | null`; null is the new chat page. An area can say `needsChat` (This chat does), and `applicableAreas` leaves it out with no session key. `CHAT_SETTINGS_OPENS_ON` stays `chat`: `resolvePage` already falls back to the first area shown, so every address on the new chat page (`?settings=compaction/history` included) opens All chats › Display, and the frame draws no area choice since only one area is shown. The existing code hid an area with no applicable page, so hiding was used rather than a disabled tab with a reason.
- **The agent.** A page is also given `agentId` where no session key names it: on the new chat page, the agent the greeting names (`agentName` in ChatArtifactWorkspace). Security's "Permissions for <agent>" (`ChatAgentPermissions`) reads it after the session key.
- **One look.** The pill, strip and button classes moved from `ChatHeaderControls.tsx` to `chat-controls-look.ts` (`CHAT_CONTROLS_PILL`, `CHAT_CONTROLS_STRIP`, `FLOATING_TRIGGER`, `FLOATING_REACH`, `STRIP_TRIGGER`, `STRIP_REACH`); `header-geometry.test.tsx` reads them there and checks both hosts use them.
- All chats settings were already global (ui.prefs, the contact card, exec approvals, this browser's storage), so the next chat uses what is set there with no further change.

## Tests and checks

- jsdom: `new-chat-controls.test.tsx` (the gear alone, opens All chats with no This chat and the agent passed, strip and pill placements, one dialog), `chat-settings-address.test.ts` (no chat: All chats alone, every address opens there), `chat-settings-security.test.tsx` (Permissions for the new chat's agent), `header-geometry.test.tsx`.
- Browser: `ui/e2e/new-chat-settings-gear.spec.ts` over the shell galleries' new pages (`gallery-shell.html?page=new`, `gallery-shell-phone.html?thread=new`); `NEWCHAT_SHOTS_DIR` takes shots. Screenshots: `.local/arc-build/shots/newchat-cog/`.
