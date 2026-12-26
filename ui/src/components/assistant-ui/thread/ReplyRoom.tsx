/**
 * One line of empty room under the text of a running reply.
 *
 * The thread stands at its end, so a new line of text pushes everything above it up. Eased (row-glide.ts), that takes a
 * moment, and until the rows have risen the new line is drawn up to a line lower than its place: over the footer, if
 * the footer stood right under it. With a line's room between them the new line comes into the room, whole, and the
 * rows then rise to open the room again. It is always there, not opened when a line is about to wrap: a list item or a
 * short paragraph ends its line with no warning.
 *
 * It closes when the reply has ended. The text stays where it is and the footer comes up to it (`useHeightReveal`'s
 * hold): the room moves to the thread's end, where the next message takes it, so the chat does not sink by a line at
 * the end of each reply.
 */
import { useRef } from "react";
import { useHeightReveal } from "@/components/ui-cards/components/reveal";
import { GLIDE_ROOM } from "./glide-units";

const CLOSE_S = 0.2;

function Room({ open }: { open: boolean }) {
  const { box, inner } = useHeightReveal(open, CLOSE_S, true);
  return (
    <div ref={box} aria-hidden className="overflow-hidden" {...{ [GLIDE_ROOM]: "" }}>
      {/* A line of reply text is 26 px (16 px at 1.625), and a new paragraph adds its 4 px margin. */}
      <div ref={inner} className="h-[30px]" />
    </div>
  );
}

/** A reply that was never seen running has no room to close. */
export function ReplyRoom({ open }: { open: boolean }) {
  const opened = useRef(open);
  if (open) opened.current = true;
  return opened.current ? <Room open={open} /> : null;
}
