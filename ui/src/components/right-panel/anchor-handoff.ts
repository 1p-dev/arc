import { createContext, useContext, useMemo, useRef } from "react";
import type { ReadingAnchor } from "@/lib/reading-anchor/geometry";

/** How the view on screen reads its place. */
export interface AnchorSource {
  capture(): ReadingAnchor | null;
}

/**
 * The reader's place, handed from the view leaving the screen to the view taking its place (FilePreviewPane's reading
 * view, its editors and an HTML page). The pane holds the place just before it swaps the view; the view drawn next
 * takes it once, when it is laid out. A view that cannot show a place (an HTML page in its frame) leaves it waiting.
 */
export interface AnchorHandoff {
  /** Keeps the place for the next view: the one given, else read from the view on screen. */
  hold(anchor?: ReadingAnchor | null): void;
  /** The place the view being drawn opens at, taken once. */
  take(): ReadingAnchor | null;
  /** Whether a place is waiting to be taken. */
  waiting(): boolean;
  /** Forgets a waiting place: the pane moved on to another file. */
  drop(): void;
  /** The next editor opens by itself (a draft brought back), so it leaves the focus where the person has it. */
  openQuietly(): void;
  /** Whether the editor being drawn takes the focus; asked once by each. */
  takeFocus(): boolean;
  /** An editor on screen says how its place is read; the returned function withdraws it. */
  register(source: AnchorSource): () => void;
}

export const AnchorHandoffContext = createContext<AnchorHandoff | null>(null);

export function useAnchorHandoff(): AnchorHandoff | null {
  return useContext(AnchorHandoffContext);
}

/** The pane's handoff. `readingPlace` reads the reading view's place, used while no editor has registered. */
export function useAnchorHandoffState(readingPlace: () => ReadingAnchor | null): AnchorHandoff {
  const readingRef = useRef(readingPlace);
  readingRef.current = readingPlace;
  const waitingRef = useRef<ReadingAnchor | null>(null);
  const sourceRef = useRef<AnchorSource | null>(null);
  const quietRef = useRef(false);
  return useMemo<AnchorHandoff>(
    () => ({
      hold(anchor) {
        const place = anchor ?? (sourceRef.current ? sourceRef.current.capture() : readingRef.current());
        // Nothing to read (an HTML page): a place already waiting is kept for the editor that comes back.
        if (place) waitingRef.current = place;
      },
      take() {
        const place = waitingRef.current;
        waitingRef.current = null;
        return place;
      },
      waiting: () => waitingRef.current !== null,
      drop() {
        waitingRef.current = null;
        quietRef.current = false;
      },
      openQuietly() {
        quietRef.current = true;
      },
      takeFocus() {
        const quiet = quietRef.current;
        quietRef.current = false;
        return !quiet;
      },
      register(source) {
        sourceRef.current = source;
        return () => {
          if (sourceRef.current === source) sourceRef.current = null;
        };
      },
    }),
    [],
  );
}
