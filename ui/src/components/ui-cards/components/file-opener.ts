import { createContext } from "react";

/**
 * Opens one of a card's files by its path in the card's workspace, in a tab beside the chat. The chat mount makes it
 * from the thread's own opener and the workspace `ui.cards.get` names (`filesWorkspaceId`), so a card never learns a
 * route or a workspace; a file chip calls it with the path the agent offered.
 */
export type OpenFile = (path: string) => void;

/**
 * The host's file opener for the card's list of files (FileChips.tsx), or null where nothing can open one: a gallery,
 * a card whose workspace is unknown, a mount with no opener above it. The chips then show their names without a press.
 */
export const OpenFileContext = createContext<OpenFile | null>(null);
