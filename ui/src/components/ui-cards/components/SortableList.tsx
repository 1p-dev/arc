import { Children, isValidElement, type ReactElement, type ReactNode, useState } from "react";
import { AnimatePresence, motion, Reorder } from "framer-motion";

import { cn } from "@/lib/utils";

import { useFormField } from "./form-context-b";
import type { ComponentProps } from "./props-b";
import { EASE, Icon, LiveRegion, SPRING, useReduce } from "./shared-b";

export type SortableListProps = {
  /** The order, as the children's component ids; the children's own order when absent. */
  value?: string[];
  onChange?: (order: string[]) => void;
  readOnly?: boolean;
  /** The list's accessible name. */
  label?: string;
};

type Item = { id: string; node: ReactNode };

function childId(child: ReactNode, i: number): string {
  if (isValidElement(child)) {
    const p = (child as ReactElement<{ id?: unknown }>).props;
    if (typeof p?.id === "string" && p.id) return p.id;
    if (child.key != null) return String(child.key).replace(/^\.\$/, "");
  }
  return `item-${i}`;
}

function orderItems(items: Item[], order: string[]): Item[] {
  const byId = new Map(items.map((it) => [it.id, it]));
  const out: Item[] = [];
  for (const id of order) {
    const it = byId.get(id);
    if (it && !out.includes(it)) out.push(it);
  }
  for (const it of items) if (!out.includes(it)) out.push(it);
  return out;
}

/**
 * Children the user puts in order: drag by the grip (Motion's Reorder) or
 * focus an item and press Alt with Up or Down. The order is the children's
 * ids and goes out through `onChange`; inside a FormFlow it is the field's
 * value. When the list locks the grips slide out and collapse, the help line
 * goes, and the items leave the tab order.
 */
export default function SortableList(props: ComponentProps<SortableListProps>) {
  const { id, label, readOnly, children } = props;
  const reduce = useReduce();
  const items: Item[] = Children.toArray(children).map((node, i) => ({ id: childId(node, i), node }));
  const controlled = Array.isArray(props.value);
  const [inner, setInner] = useState<string[]>(() => items.map((it) => it.id));
  const ordered = orderItems(items, controlled ? props.value! : inner);
  const order = ordered.map((it) => it.id);
  const { locked: formLocked, changed } = useFormField(id, { getValue: () => order });
  const locked = Boolean(readOnly) || formLocked;
  const [announce, setAnnounce] = useState("");

  const emit = (next: string[]) => {
    if (!controlled) setInner(next);
    props.onChange?.(next);
    changed();
  };
  const move = (itemId: string, delta: number) => {
    const i = order.indexOf(itemId);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= order.length) return;
    const next = order.slice();
    [next[i], next[j]] = [next[j], next[i]];
    setAnnounce(`Moved to position ${j + 1} of ${next.length}`);
    emit(next);
  };
  const n = ordered.length;

  return (
    <div className="uicb-sortable-wrap">
      <Reorder.Group axis="y" values={ordered} onReorder={(xs: Item[]) => (locked ? undefined : emit(xs.map((it) => it.id)))} as="ul" className="uicb-sortable" aria-label={label}>
        {ordered.map((it, i) => (
          <Reorder.Item
            key={it.id}
            value={it}
            as="li"
            className={cn("uicb-sort-item", locked && "uicb-sort-item-locked")}
            style={{ borderRadius: 12 }}
            dragListener={!locked}
            whileDrag={reduce || locked ? {} : { boxShadow: "var(--uc-sh-floating)", scale: 1.02 }}
            transition={reduce ? { duration: 0 } : SPRING}
            tabIndex={locked ? -1 : 0}
            aria-disabled={locked ? "true" : undefined}
            data-item={it.id}
            onKeyDown={(e: React.KeyboardEvent) => {
              if (locked || !e.altKey) return;
              if (e.key === "ArrowUp") {
                e.preventDefault();
                e.stopPropagation();
                move(it.id, -1);
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                e.stopPropagation();
                move(it.id, 1);
              }
            }}
          >
            <AnimatePresence initial={false}>
              {!locked ? (
                <motion.span
                  key="grip"
                  className="uicb-sort-grip"
                  aria-hidden="true"
                  data-grip=""
                  initial={{ width: 24, opacity: 1, x: 0, marginRight: -4 }}
                  animate={{ width: 24, opacity: 1, x: 0, marginRight: -4 }}
                  exit={{ width: 0, opacity: 0, x: -8, marginRight: -10 }}
                  transition={reduce ? { duration: 0 } : { duration: 0.22, ease: EASE }}
                  style={{ marginLeft: -4 }}
                >
                  <Icon name="grip-vertical" />
                </motion.span>
              ) : null}
            </AnimatePresence>
            <span className="uicb-sort-n uicb-round" aria-hidden="true">
              {i + 1}
            </span>
            <span className="uicb-sr">
              Position {i + 1} of {n}.
            </span>
            <div className="uicb-sort-t">{it.node}</div>
          </Reorder.Item>
        ))}
      </Reorder.Group>
      <AnimatePresence initial={false}>
        {!locked ? (
          <motion.p key="help" className="uicb-sort-help" exit={{ opacity: 0, height: 0, marginTop: 0 }} transition={{ duration: reduce ? 0 : 0.2 }}>
            Drag the handle, or focus an item and press Alt + Up or Down.
          </motion.p>
        ) : null}
      </AnimatePresence>
      <LiveRegion text={announce} />
    </div>
  );
}
