import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";
import { copiedAnchorOf, COPIED_POPUP_MS, useCopiedPopup } from "@/components/assistant-ui/thread/copied-popup";
import { copyTextQuietly } from "@/lib/copy-text";
import { cn } from "@/lib/utils";

/**
 * A block of text meant to be pasted into an agent or a harness, which copies
 * its whole text when it is clicked anywhere (Frank, 2026-11-15: "make the
 * agent prompt in mcp (and any agent prompts) copy on click"). ONE COMPONENT
 * for every such prompt, so each behaves the same: the MCP page's setup and
 * connect prompts, the skill text, the watch line and the stdio config, and
 * the harness block in the API keys dialog (all drawn by `CopyBlock`).
 *
 * - Hover or focus shows a "Click to copy" label and a highlight; the copy
 *   shows "Copied!" at the pointer, the same pill the chat's code blocks use
 *   (`copied-popup`), and a screen reader hears "Copied" through a live region
 *   that stays mounted.
 * - A drag that selects text inside the block copies nothing, so a part of the
 *   prompt can still be taken by hand.
 * - The block is a button in the tab order: Enter or Space copies it.
 * - `text` is what is copied, in full. `shown` is what is drawn when that
 *   differs, as when a key inside it is masked on screen.
 *
 * It holds no button, since a button inside a `role="button"` is dropped from
 * the accessibility tree: a Copy button belongs beside the block, not in it.
 */

/** Whether some of the block's own text is selected, so a click that ends a drag is not a copy. */
export function hasSelectionWithin(block: HTMLElement): boolean {
  const selection = typeof window !== "undefined" ? window.getSelection() : null;
  if (!selection || selection.isCollapsed || selection.toString().length === 0) return false;
  return [selection.anchorNode, selection.focusNode].some((node) => node !== null && block.contains(node));
}

export function CopyablePrompt({
  text,
  shown = text,
  copyWhat,
  wrap = false,
  onCopied,
  className,
}: {
  /** What a click copies, whole. */
  text: string;
  /** What is drawn, when it is not `text` itself. */
  shown?: ReactNode;
  /** Names the prompt for assistive technology and the prompt box shown when the clipboard is refused. */
  copyWhat: string;
  /** Wrap long lines (a prompt) rather than scroll them (a command). */
  wrap?: boolean;
  /** Told once the text is on the clipboard, by a click or a key. */
  onCopied?: () => void;
  className?: string;
}) {
  const { copied, show, popup } = useCopiedPopup({ announce: false });
  const [announcement, setAnnouncement] = useState("");
  const clear = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (clear.current) clearTimeout(clear.current);
  }, []);

  const copy = (event: MouseEvent<HTMLDivElement> | KeyboardEvent<HTMLDivElement>) => {
    // The event is spent once this returns, and the clipboard answers later.
    const anchor = copiedAnchorOf(event);
    void copyTextQuietly(text, copyWhat).then((done) => {
      if (!done) return;
      show(anchor);
      onCopied?.();
      setAnnouncement("Copied");
      if (clear.current) clearTimeout(clear.current);
      clear.current = setTimeout(() => setAnnouncement(""), COPIED_POPUP_MS);
    });
  };

  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={`Click to copy ${copyWhat}`}
      data-copyable-prompt
      onClick={(event) => {
        if (hasSelectionWithin(event.currentTarget)) return;
        copy(event);
      }}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        copy(event);
      }}
      className={cn(
        "group/prompt relative cursor-pointer rounded-lg outline-none transition-shadow",
        "hover:shadow-[0_0_0_2px_hsl(var(--ring)/0.35)] focus-visible:shadow-[0_0_0_2px_hsl(var(--ring))]",
        className,
      )}
    >
      <pre
        className={cn(
          "overflow-x-auto rounded-lg bg-muted p-3 font-mono text-[11px] leading-relaxed text-foreground transition-colors group-hover/prompt:bg-[color-mix(in_srgb,hsl(var(--muted))_85%,hsl(var(--foreground)))]",
          wrap ? "whitespace-pre-wrap break-words" : "whitespace-pre",
        )}
      >
        {shown}
      </pre>
      {/* select-none keeps the label out of a drag-select. */}
      <span
        aria-hidden="true"
        data-copyable-prompt-hint
        className="pointer-events-none absolute right-2 top-2 inline-flex select-none items-center gap-1 rounded-xl border border-border bg-popover px-2 py-0.5 text-xs text-popover-foreground opacity-0 shadow-sm transition-opacity group-hover/prompt:opacity-100 group-focus-visible/prompt:opacity-100"
      >
        {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
        {copied ? "Copied" : "Click to copy"}
      </span>
      <span role="status" className="sr-only">
        {announcement}
      </span>
      {popup}
    </div>
  );
}
