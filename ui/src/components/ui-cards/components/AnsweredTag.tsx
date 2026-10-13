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
};

/**
 * The tag an answered card carries, with the small round x ("Change answer")
 * that reopens it. The x is a real button with that accessible name; it is
 * absent when the card is read-only. `text` and `reopenable` are the names the
 * chat mount (chat/UiCardEntry.tsx) already uses. The tag is no live region: it
 * is drawn with its word, which a screen reader does not announce, so the
 * mount says the word through the card's footer region, there before it.
 */
export default function AnsweredTag({ text, reopenable = true, onAction, readOnly }: ComponentProps<AnsweredTagProps>) {
  return (
    <span className="uc-answered" data-view="AnsweredTag">
      <ChromeIcon name="check" size="sm" />
      {typeof text === "string" && text ? text : "Answered"}
      {reopenable && !readOnly ? (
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
