import { createContext } from "react";

/**
 * Tells the surface a list of files has drawn its chips, by the list's component id; the returned function says it
 * has gone. Every file starts kept, so until its list has drawn (its chunk still loading, or failed to load) a press
 * carries no kept list for it, and the door refuses a final press without one (UiSurface's press,
 * `runtime/src/ui-cards/file-chips.ts`). Null outside a surface (a test drawing the chips alone).
 */
export type FilesDrawn = (listId: string) => () => void;

export const FilesDrawnContext = createContext<FilesDrawn | null>(null);
