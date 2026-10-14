import { createContext } from "react";

/**
 * How a surface that is not a sidebar row (the avatar strip, the helpers map)
 * opens a chat when the page is not the main app.
 *
 * `useOpenChat` pushes a `/chat/...` history entry, which is right inside
 * <Layout>. The Sidekick side panel is outside it, on its own `/sidekick/...`
 * routes: there the same click has to go the panel's way, exactly as the
 * panel's chat list already does through SidebarRecentChats's `sidekick.onOpen`.
 * The panel provides its opener here; everywhere else the context is null and
 * the opener behaves as it always did.
 */
export const ChatOpenerContext = createContext<((sessionKey: string) => void) | null>(null);
