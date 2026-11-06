import { createContext } from "react";

/**
 * Where a list of files keeps the paths the person took off, by the list's component id: the host's per-round store
 * (host/removed-files.ts), so a removal outlives a remount, a reload and the agent's revisions until the person answers.
 * Null where the card cannot be answered here (read only, answered, a gallery): the list then keeps nothing.
 */
export type RemovedFilesStore = {
  read: (listId: string) => string[];
  write: (listId: string, paths: readonly string[]) => void;
};

export const RemovedFilesContext = createContext<RemovedFilesStore | null>(null);
