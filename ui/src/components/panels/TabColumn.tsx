import { useRef, type ComponentPropsWithoutRef, type RefObject } from "react";
import { OverlayScrollbar } from "@/components/OverlayScrollbar";

/**
 * A tab's column for a thing out of the chat, a card or a to-do list: a reply's width, scrolled by the tab. The thin
 * overlay bar takes no room, so what is in the column never shifts when it grows past the tab:
 * the native bar is hidden, as PageShell's is.
 */
export function TabColumn({ scrollRef, children, ...scroller }: { scrollRef?: RefObject<HTMLDivElement> } & Omit<ComponentPropsWithoutRef<"div">, "className">) {
  const own = useRef<HTMLDivElement>(null);
  const ref = scrollRef ?? own;
  return (
    <div className="relative h-full">
      <div ref={ref} {...scroller} className="scrollbar-none h-full overflow-y-auto">
        <div className="relative mx-auto max-w-2xl px-5 py-6">{children}</div>
      </div>
      <OverlayScrollbar scrollRef={ref} />
    </div>
  );
}
