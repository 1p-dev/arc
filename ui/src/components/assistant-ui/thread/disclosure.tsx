// Shared disclosure / animation primitives: expanded-state stores that survive
// streaming remounts, the hooks that read them, an animated collapse wrapper,
// a copy-to-clipboard <pre>, and the streaming indicators.

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Copy, Loader2 } from "lucide-react";

// Expanded-state store (survives component remounts during streaming)

/** Module-level map so expanded state persists across remounts during streaming. */
export const expandedStore = new Map<string, boolean>();

/** Module-level map for card child/event expanded indices (survives remounts). */
const cardExpandedStore = new Map<string, number | null>();

/** Module-level map for boolean toggles (e.g. instructions disclosure). */
const toggleStore = new Map<string, boolean>();

/** Hook for a boolean toggle that survives streaming remounts. */
export function useStableToggle(storeKey: string, initial = false): [boolean, () => void] {
  const [open, setOpenRaw] = useState(() => toggleStore.get(storeKey) ?? initial);
  useEffect(() => {
    if (toggleStore.has(storeKey)) {
      setOpenRaw(toggleStore.get(storeKey)!);
    }
  }, [storeKey]);
  const toggle = useCallback(() => {
    setOpenRaw((prev) => {
      const next = !prev;
      toggleStore.set(storeKey, next);
      return next;
    });
  }, [storeKey]);
  return [open, toggle];
}

/** Hook for card expanded index that survives streaming remounts. */
export function useCardExpanded(storeKey: string): [number | null, (idx: number | null) => void] {
  const [expandedIdx, setExpandedIdxRaw] = useState<number | null>(
    () => cardExpandedStore.get(storeKey) ?? null,
  );
  // Sync from store if storeKey changes
  useEffect(() => {
    if (cardExpandedStore.has(storeKey)) {
      setExpandedIdxRaw(cardExpandedStore.get(storeKey)!);
    }
  }, [storeKey]);
  const setExpandedIdx = useCallback(
    (idx: number | null) => {
      setExpandedIdxRaw(idx);
      cardExpandedStore.set(storeKey, idx);
    },
    [storeKey],
  );
  return [expandedIdx, setExpandedIdx];
}

export const AnimatedCollapse = ({ open, children }: { open: boolean; children: ReactNode }) => {
  const contentRef = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number | "auto">(open ? "auto" : 0);
  const prevOpen = useRef(open);

  useEffect(() => {
    if (!contentRef.current) return;
    if (open && !prevOpen.current) {
      // Expanding: measure then animate from 0 to measured height
      const h = contentRef.current.scrollHeight;
      setHeight(0);
      // Force reflow before setting target height
      requestAnimationFrame(() => {
        setHeight(h);
        // After transition, switch to auto so content can reflow
        const timer = setTimeout(() => setHeight("auto"), 200);
        return () => clearTimeout(timer);
      });
    } else if (!open && prevOpen.current) {
      // Collapsing: set explicit height first, then animate to 0
      const h = contentRef.current.scrollHeight;
      setHeight(h);
      requestAnimationFrame(() => setHeight(0));
    }
    prevOpen.current = open;
  }, [open]);

  return (
    <div
      style={{
        height: height === "auto" ? "auto" : `${height}px`,
        overflow: "hidden",
        transition: height === "auto" ? "none" : "height 200ms ease-in-out",
      }}
    >
      <div ref={contentRef}>{children}</div>
    </div>
  );
};

/** Small copy-to-clipboard button overlay for pre blocks. */
export const CopyablePre = ({ text, className }: { text: string; className?: string }) => {
  const [copied, setCopied] = useState(false);
  const handleCopy = () => {
    navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div className="relative group/copy">
      <pre className={`overflow-x-auto m-0 ${className ?? ""}`}>{text}</pre>
      <button
        type="button"
        onClick={handleCopy}
        className="absolute top-1 right-1 p-1 rounded bg-background/80 border border-border text-muted-foreground hover:text-foreground opacity-0 group-hover/copy:opacity-100 transition-opacity"
      >
        {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
      </button>
    </div>
  );
};

/** Animated bars shown while waiting for the first token. */
export const ThinkingIndicator = () => (
  <div className="flex items-center gap-1 h-6 my-1">
    <span className="block w-1 h-3 rounded-full bg-foreground/40 animate-thinking-1" />
    <span className="block w-1 h-4 rounded-full bg-foreground/40 animate-thinking-2" />
    <span className="block w-1 h-3 rounded-full bg-foreground/40 animate-thinking-3" />
  </div>
);

/** Shown when the assistant is streaming an artifact block. */
export const ArtifactStreamingIndicator = () => (
  <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/50 px-3 py-2.5">
    <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
    <span className="text-sm text-muted-foreground">Generating artifact...</span>
  </div>
);
