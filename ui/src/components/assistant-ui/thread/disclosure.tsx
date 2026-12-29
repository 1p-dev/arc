// Shared disclosure / animation primitives: expanded-state stores that survive
// streaming remounts, the hooks that read them, an animated collapse wrapper,
// and a copy-to-clipboard <pre>.

import { useCallback, useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import { Check, Copy, Loader2 } from "lucide-react";
import { useHeightReveal, type HeightRevealHold } from "@/components/ui-cards/components/reveal";
import { cn } from "@/lib/utils";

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

const COLLAPSE_S = 0.2;

function isFocusableButton(el: Element | null): el is HTMLButtonElement {
  return el instanceof HTMLButtonElement && !el.disabled && !el.closest("[inert], [hidden], [aria-hidden='true']");
}

function findInPrecedingSiblings(start: Element): HTMLButtonElement | null {
  for (let sib = start.previousElementSibling; sib; sib = sib.previousElementSibling) {
    if (isFocusableButton(sib)) return sib;
    const expanded = Array.from(sib.querySelectorAll("button[aria-expanded]")).find(isFocusableButton);
    if (expanded) return expanded;
  }
  return null;
}

/** Finds the toggle button that owns a collapsing body so closing never drops focus. */
function findToggleButton(box: HTMLElement): HTMLButtonElement | null {
  const controlledIds = new Set<string>();
  if (box.id) controlledIds.add(box.id);
  for (const node of box.querySelectorAll("[id]")) {
    if (node.id) controlledIds.add(node.id);
  }
  if (controlledIds.size > 0) {
    for (const btn of box.ownerDocument.querySelectorAll("button[aria-controls]")) {
      if (box.contains(btn) || !isFocusableButton(btn)) continue;
      const ids = (btn.getAttribute("aria-controls") ?? "").trim().split(/\s+/);
      if (ids.some((id) => controlledIds.has(id))) return btn;
    }
  }
  const direct = findInPrecedingSiblings(box);
  if (direct) return direct;
  const parent = box.parentElement;
  if (parent && parent.children.length === 1) {
    return findInPrecedingSiblings(parent);
  }
  return null;
}

/** Opens and closes by its own height; at once under reduced motion (`useHeightReveal`).
 *  Pass `slideOnMount` when a lazily mounted body should start at 0 px and slide open on the next frame
 *  while staying immediately accessible (`open` drives `inert` and `aria-hidden`, not the delayed slide state). */
export const AnimatedCollapse = ({
  open,
  slideOnMount = false,
  hold = false,
  children,
}: {
  open: boolean;
  slideOnMount?: boolean;
  /** Keep the box's top in place on screen while it closes (`useHeightReveal` + `keepInPlace`). */
  hold?: HeightRevealHold;
  children: ReactNode;
}) => {
  const [slidOpen, setSlidOpen] = useState(false);
  useEffect(() => {
    if (!slideOnMount) return;
    if (!open) {
      setSlidOpen(false);
      return;
    }
    const frame = requestAnimationFrame(() => setSlidOpen(true));
    return () => cancelAnimationFrame(frame);
  }, [open, slideOnMount]);
  const visualOpen = slideOnMount ? open && slidOpen : open;
  const { box, inner, collapsed } = useHeightReveal(visualOpen, COLLAPSE_S, hold);
  // Manage `inert` and `aria-hidden` imperatively so focus inside a closing body can move
  // back to its toggle before the browser blurs it or flags an aria-hidden focused descendant.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    if (open) {
      el.removeAttribute("inert");
      el.removeAttribute("aria-hidden");
      return;
    }
    const active = el.ownerDocument.activeElement;
    if (active && el.contains(active)) {
      const toggle = findToggleButton(el);
      if (toggle) toggle.focus({ preventScroll: true });
      else if (active instanceof HTMLElement) active.blur();
    }
    el.setAttribute("inert", "");
    el.setAttribute("aria-hidden", "true");
  }, [open, box]);
  return (
    // `overflow-clip`, not `overflow-hidden`: clips the height animation without
    // creating a scroll container, so sticky controls inside an open body still
    // stick to the thread viewport.
    <div ref={box} className={cn("overflow-clip", !open && collapsed && "invisible")}>
      {/* A block formatting context, so a first or last child's margin stays inside and is measured: without it the
          margin collapsed through, was not in the measured height, and the box snapped by it when it went to auto. */}
      <div ref={inner} className="flow-root">
        {children}
      </div>
    </div>
  );
};

/** "3.2k" for a character count: exact under a thousand, one decimal to
 * 100k, whole thousands to a million, then millions. */
export function formatCharCount(count: number): string {
  if (count < 1000) return String(count);
  if (count < 100_000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

/** Small copy-to-clipboard button overlay for pre blocks. `sizeBadge` adds
 * the text's character count at the bottom right, a small readout so the
 * size of a tool result is visible without scrolling it (operator,
 * 2026-09-16). */
export const CopyablePre = ({
  text,
  className,
  sizeBadge = false,
}: {
  text: string;
  className?: string;
  sizeBadge?: boolean;
}) => {
  const [copied, setCopied] = useState(false);
  const handleCopy = () => {
    navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div className="relative group/copy">
      {/* Wraps rather than scrolls, matching the chat code block: a long URL,
          path or unbroken token should reflow instead of hiding behind a
          horizontal scrollbar. `anywhere` rather than `break-word` so the
          block's min-content width does not stay at the full token width. */}
      <pre
        className={`overflow-x-auto m-0 whitespace-pre-wrap [overflow-wrap:anywhere] ${className ?? ""}`}
      >{text}</pre>
      <button
        type="button"
        onClick={handleCopy}
        className="absolute top-1 right-1 p-1 rounded bg-background/80 border border-border text-muted-foreground hover:text-foreground opacity-0 group-hover/copy:opacity-100 transition-opacity"
      >
        {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
      </button>
      {sizeBadge ? (
        <span
          data-testid="pre-size-badge"
          aria-label={`${text.length.toLocaleString()} characters`}
          title={`${text.length.toLocaleString()} characters`}
          className="pointer-events-none absolute bottom-1 right-1.5 rounded border border-border bg-background/80 px-1 py-px text-[10px] leading-none tabular-nums text-muted-foreground"
        >
          {formatCharCount(text.length)}
        </span>
      ) : null}
    </div>
  );
};

