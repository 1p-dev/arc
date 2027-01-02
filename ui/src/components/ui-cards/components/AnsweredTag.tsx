import type { ReactNode } from "react";
import { AnimatePresence, motion } from "framer-motion";

import { cn } from "@/lib/utils";

import { REOPEN_ACTION } from "../host/canon";
import type { ComponentProps } from "./props-b";
import { ChromeIcon } from "./icons";

export type AnsweredTagProps = {
  /** The word the tag shows; "Answered" by default, "Booked" or "Connected" where the card knows better. */
  text?: string;
  /** Whether the small round x is drawn. It emits `reopen`; the card's next answer is a revision (DECISIONS 27). */
  reopenable?: boolean;
  /**
   * An unseen copy, the tag's own width, that the card's head keeps as room (chat/CardHead.tsx): hidden from screen
   * readers, with no button in it, no `data-view`, and its word drawn by the stylesheet rather than written in the
   * page, so nothing, a search of the page's words among them, takes it for the tag.
   */
  ghost?: boolean;
};

/**
 * The tag an answered card carries, with the small round x ("Change answer")
 * that reopens it. The x is a real button with that accessible name; it is
 * absent when the card is read-only. `text` and `reopenable` are the names the
 * chat mount (chat/UiCardEntry.tsx) already uses. The tag is no live region: it
 * is drawn with its word, which a screen reader does not announce, so the
 * mount says the word through the card's footer region, there before it.
 */
export default function AnsweredTag({ text, reopenable = true, ghost, onAction, readOnly }: ComponentProps<AnsweredTagProps>) {
  const word = typeof text === "string" && text ? text : "Answered";
  return (
    <span className="uc-answered" data-view={ghost ? undefined : "AnsweredTag"} aria-hidden={ghost ? "true" : undefined}>
      <ChromeIcon name="check" size="sm" />
      {/* A long word may be cut at its end on a phone: the whole of it shows on hover. */}
      {ghost ? (
        <span className="uc-answered-word" data-word={word} />
      ) : (
        <span className="uc-answered-word" title={word}>
          {word}
        </span>
      )}
      {reopenable && !readOnly && ghost ? (
        <span className="uc-answered-change" />
      ) : reopenable && !readOnly ? (
        <button type="button" className="uc-answered-change" aria-label="Change answer" title="Change answer" onClick={() => onAction({ name: REOPEN_ACTION })}>
          <ChromeIcon name="x" />
        </button>
      ) : null}
    </span>
  );
}

/**
 * A reserved-height slot for a value that can change state (a caption that
 * becomes a pill): the slot keeps its tallest state's height and the current
 * content crossfades in place, so nothing below it moves.
 */
export function Slot({ k, children, align = "left", className }: { k: string | number; children: ReactNode; align?: "left" | "right"; className?: string }) {
  return (
    <span className={cn("uc-slot", className)} data-align={align === "right" ? "right" : undefined}>
      <AnimatePresence mode="wait" initial={false}>
        <motion.span key={k} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.15 }}>
          {children}
        </motion.span>
      </AnimatePresence>
    </span>
  );
}
