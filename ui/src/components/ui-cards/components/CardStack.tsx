import { Children, isValidElement, type ReactElement, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { motion } from "framer-motion";

import { cn } from "@/lib/utils";

import Button from "./Button";
import { type ActionRef, type CardState, childHost, type ComponentProps } from "./props-b";
import { Icon, SPRING_DECK, useReduce } from "./shared-b";
import Segmented from "./Segmented";

export type CardStackProps = {
  /** Whether a focused card offers Choose. */
  choose?: boolean;
  /** The chosen child's component id. */
  value?: string | null;
  onChange?: (id: string) => void;
  /** Emitted on Choose with the chosen id as `value` in its context. */
  action?: ActionRef;
  /** The stack's name: the deck button's label and the fan's title ("5 car sites in Germany"). */
  label?: string;
} & CardState;

type Item = { id: string; node: ReactNode };

const CARD_W = 236;
const CARD_H = 268;

function childId(child: ReactNode, i: number): string {
  if (isValidElement(child)) {
    const p = (child as ReactElement<{ id?: unknown }>).props;
    if (typeof p?.id === "string" && p.id) return p.id;
    if (child.key != null) return String(child.key).replace(/^\.\$/, "");
  }
  return `card-${i}`;
}

/** The deck geometry, the single source of truth: the deck shows it and the fan returns to it. Depth 0 is the top card. */
function stackPose(depth: number): { r: number; x: number; y: number } {
  const known = [
    { r: 0, x: 0, y: 0 },
    { r: 3, x: 10, y: -1 },
    { r: -4, x: -10, y: 4 },
    { r: 7, x: 24, y: 9 },
    { r: -9, x: -26, y: 14 },
  ];
  if (depth < known.length) return known[depth];
  const sign = depth % 2 ? 1 : -1;
  return { r: sign * (9 + (depth - 4) * 2), x: sign * (26 + (depth - 4) * 2), y: 14 + (depth - 4) * 5 };
}

type Pose = { x: number; y: number; rotate: number; scale: number; zIndex: number };

/**
 * Children as a deck of cards that opens to a fullscreen fan. The fan's
 * anchor animates from the deck's measured rect to the viewport centre and
 * back, with the deck's cards kept mounted underneath, so the return lands
 * exactly. One shadow value animates with the move; the scrim fades; the
 * scrollbar gutter is reserved while scroll is locked; Esc and blank space
 * close (or drop a focused card first); focus is trapped and returned; one
 * 270 ms bounce-0 move with no stagger. A focused card grows by real size;
 * Choose is the small button; the chosen card is on top as the fan collapses.
 */
export default function CardStack(props: ComponentProps<CardStackProps>) {
  const { id, choose, action, label, answered, busy, readOnly, children } = props;
  const reduce = useReduce();
  const items: Item[] = Children.toArray(children).map((node, i) => ({ id: childId(node, i), node }));
  const n = items.length;
  const controlled = props.value !== undefined;
  const [inner, setInner] = useState<string | null>(null);
  const chosen = controlled ? (props.value ?? null) : inner;
  const locked = readOnly || Boolean(answered);

  const [open, setOpen] = useState(false);
  const [view, setView] = useState<"fan" | "grid">("fan");
  const [focus, setFocus] = useState<string | null>(null);
  const [centred, setCentred] = useState(false);
  const [deckRect, setDeckRect] = useState<{ left: number; top: number } | null>(null);
  const [w, setW] = useState(() => (typeof window !== "undefined" ? window.innerWidth : 1024));
  const deckBtn = useRef<HTMLButtonElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const cardRefs = useRef<Record<string, HTMLElement | null>>({});
  const closing = useRef(false);
  const centredRef = useRef(false);
  centredRef.current = centred;
  const openFrames = useRef<number[]>([]);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const focusRef = useRef<string | null>(null);
  focusRef.current = focus;

  useEffect(() => {
    const f = () => setW(window.innerWidth);
    window.addEventListener("resize", f);
    return () => window.removeEventListener("resize", f);
  }, []);

  const measure = () => {
    const r = deckBtn.current?.getBoundingClientRect();
    if (r) setDeckRect({ left: r.left, top: r.top });
  };
  const openDeck = () => {
    if (n === 0) return;
    measure();
    closing.current = false;
    setView("fan");
    setCentred(false);
    setOpen(true);
    const first = requestAnimationFrame(() => {
      const second = requestAnimationFrame(() => {
        openFrames.current = [];
        setCentred(true);
      });
      openFrames.current = [second];
    });
    openFrames.current = [first];
  };
  const closeNow = useCallback(() => {
    for (const f of openFrames.current) cancelAnimationFrame(f);
    openFrames.current = [];
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = null;
    closing.current = false;
    setFocus(null);
    setCentred(false);
    setOpen(false);
  }, []);
  const close = useCallback(() => {
    if (!centredRef.current) {
      // Closed before the fan landed: nothing has moved, so nothing needs to travel back.
      closeNow();
      return;
    }
    setFocus(null);
    closing.current = true;
    setCentred(false);
    // The anchor reports when it has landed; a return that never reports (a hidden tab, a stopped frame loop) still closes.
    closeTimer.current = setTimeout(closeNow, reduce ? 50 : 800);
  }, [closeNow, reduce]);
  const onAnchorSettled = () => {
    if (closing.current && !centredRef.current) closeNow();
  };
  useEffect(() => () => closeNow(), [closeNow]);
  const closeCurrent = useCallback(() => {
    if (view === "grid") closeNow();
    else close();
  }, [view, close, closeNow]);

  // Scroll lock, Escape, the focus trap, and the first focus once the fan has landed.
  useEffect(() => {
    if (!open) return;
    document.documentElement.setAttribute("data-uicb-lock", "true");
    const k = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (focusRef.current) setFocus(null);
        else closeCurrent();
      } else if (e.key === "Tab" && overlay.current) {
        const nodes = Array.from(overlay.current.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], [tabindex="0"]'));
        if (!nodes.length) return;
        const i = nodes.indexOf(document.activeElement as HTMLElement);
        if (e.shiftKey && i <= 0) {
          e.preventDefault();
          nodes[nodes.length - 1].focus();
        } else if (!e.shiftKey && i === nodes.length - 1) {
          e.preventDefault();
          nodes[0].focus();
        }
      }
    };
    window.addEventListener("keydown", k);
    const top = items[items.length - 1]?.id;
    const t = setTimeout(() => {
      const first = top ? cardRefs.current[top] : null;
      if (first && overlay.current?.contains(document.activeElement) !== true) first.focus();
    }, 420);
    return () => {
      window.removeEventListener("keydown", k);
      clearTimeout(t);
      document.documentElement.removeAttribute("data-uicb-lock");
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, closeCurrent]);

  // Focus returns to the deck when the fan has gone.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !open) deckBtn.current?.focus({ preventScroll: true });
    wasOpen.current = open;
  }, [open]);

  const orderFor = (c: string | null): Item[] => (c && items.some((it) => it.id === c) ? [...items.filter((it) => it.id !== c), items.find((it) => it.id === c)!] : items);
  const pickCard = (it: Item) => {
    if (!controlled) setInner(it.id);
    props.onChange?.(it.id);
    if (action) props.onAction({ name: action.event.name, context: { ...(action.event.context ?? {}), value: it.id } });
    setFocus(null);
    requestAnimationFrame(() => close());
  };

  const narrow = w < 700;
  const spread = narrow ? 34 : Math.min(170, (w - 300) / Math.max(n - 1, 1));
  const fanPos = (i: number, ord: Item[]): Pose => {
    const k = i - (n - 1) / 2;
    if (focus) {
      const fi = ord.findIndex((it) => it.id === focus);
      if (ord[i].id === focus) return { x: 0, y: -16, rotate: 0, scale: 1, zIndex: 20 };
      const d = i - fi;
      return { x: d * (narrow ? 26 : 64) + Math.sign(d) * (narrow ? 70 : 170), y: 24, rotate: d * 4, scale: 0.94, zIndex: 10 - Math.abs(d) };
    }
    return narrow
      ? { x: k * spread, y: Math.abs(k) * 10, rotate: k * 5, scale: 1, zIndex: 10 - Math.abs(Math.round(k)) }
      : { x: k * spread, y: Math.abs(k) * Math.abs(k) * 9, rotate: k * 6, scale: 1, zIndex: 10 + i };
  };
  const t = reduce ? { duration: 0 } : SPRING_DECK;
  const shadow = "var(--uc-sh-raised)";
  const shadowLift = "var(--uc-sh-floating)";
  const ord = orderFor(chosen);
  const chosenItem = items.find((it) => it.id === chosen);
  const titleId = `${id}-fan-title`;
  const centre = { x: Math.max(0, (w - CARD_W) / 2), y: Math.max(0, (typeof window !== "undefined" ? window.innerHeight : 800) / 2 - CARD_H / 2) };

  const face = (it: Item, opts: { focused?: boolean; inFan?: boolean }) => (
    <>
      <div className="uicb-rcard-face">{it.node}</div>
      {chosen === it.id ? (
        <span className="uicb-answered uicb-rcard-chosen">
          <Icon name="check" size="sm" />
          Chosen
        </span>
      ) : null}
      {opts.focused && opts.inFan && choose && !locked ? (
        <div className="uicb-rcard-actions">
          <Button
            {...childHost(props, `${it.id}-choose`)}
            variant="primary"
            label="Choose"
            busy={busy && chosen === it.id}
            action={action ?? { event: { name: "choose" } }}
            onAction={() => pickCard(it)}
          />
        </div>
      ) : null}
    </>
  );

  return (
    <div className="uicb-stack">
      <div className="uicb-deck-stage">
        <button ref={deckBtn} type="button" className="uicb-deck" aria-label={`Open ${label ?? `${n} cards`}`} aria-expanded={open ? "true" : "false"} aria-haspopup="dialog" onClick={openDeck}>
          {ord.map((it, i) => {
            const s = stackPose(n - 1 - i);
            return (
              <motion.div
                key={it.id}
                className="uicb-rcard"
                style={{ zIndex: i, borderRadius: 20, boxShadow: chosen === it.id ? `${shadow}, var(--uc-sel-ring)` : shadow, visibility: open ? "hidden" : "visible" }}
                initial={false}
                animate={{ rotate: s.r, x: s.x, y: s.y }}
                transition={t}
              >
                {face(it, {})}
              </motion.div>
            );
          })}
        </button>
      </div>
      <p className="uicb-deck-caption">
        {chosenItem ? (
          <>
            <b>Chosen:</b> card {items.indexOf(chosenItem) + 1} of {n}
          </>
        ) : (
          <b>{label ?? `${n} cards`}</b>
        )}
      </p>
      {open && typeof document !== "undefined"
        ? createPortal(
            <div className="ui-card uicb-overlay" role="dialog" aria-modal="true" aria-labelledby={titleId} ref={overlay} data-view={view}>
              <motion.div className="uicb-overlay-scrim" onClick={() => (focus ? setFocus(null) : closeCurrent())} initial={{ opacity: 0 }} animate={{ opacity: centred ? 1 : 0 }} transition={{ duration: reduce ? 0 : 0.22 }} />
              <motion.div className="uicb-overlay-bar" initial={{ opacity: 0 }} animate={{ opacity: centred ? 1 : 0 }} transition={{ duration: reduce ? 0 : 0.18 }}>
                <span className="uicb-overlay-title" id={titleId}>
                  {label ?? `${n} cards`}
                </span>
                <span className="uicb-overlay-tools">
                  <Segmented
                    label="View"
                    value={view}
                    onChange={(v) => {
                      setFocus(null);
                      setView(v as "fan" | "grid");
                    }}
                    options={[
                      { value: "fan", label: "Fan" },
                      { value: "grid", label: "Grid" },
                    ]}
                  />
                  <button type="button" className="uicb-btn uicb-btn-icon" aria-label="Close" onClick={closeCurrent}>
                    <Icon name="x" />
                  </button>
                </span>
              </motion.div>
              {view === "fan" ? (
                <div className="uicb-fan-stage" onClick={() => (focus ? setFocus(null) : close())}>
                  <motion.div
                    className="uicb-fan-anchor"
                    onClick={(e) => e.stopPropagation()}
                    initial={false}
                    animate={centred ? centre : { x: deckRect?.left ?? 0, y: deckRect?.top ?? 0 }}
                    transition={t}
                    onAnimationComplete={onAnchorSettled}
                  >
                    {ord.map((it, i) => {
                      const p = fanPos(i, ord);
                      const s = stackPose(n - 1 - i);
                      const focused = focus === it.id;
                      return (
                        <motion.div
                          key={it.id}
                          className={cn("uicb-rcard uicb-fan-card", focused && "uicb-rcard-focused")}
                          role="button"
                          tabIndex={0}
                          aria-pressed={focused ? "true" : "false"}
                          aria-label={`Card ${items.indexOf(it) + 1} of ${n}`}
                          ref={(el) => {
                            cardRefs.current[it.id] = el;
                          }}
                          style={{ position: "absolute", borderRadius: 20, zIndex: centred ? p.zIndex : i, boxShadow: focused ? shadowLift : shadow }}
                          animate={centred ? { x: p.x, y: p.y, rotate: p.rotate, scale: p.scale } : { x: s.x, y: s.y, rotate: s.r, scale: 1 }}
                          transition={t}
                          onClick={(e) => {
                            e.stopPropagation();
                            setFocus(focused ? null : it.id);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              setFocus(focused ? null : it.id);
                            }
                          }}
                        >
                          {face(it, { focused, inFan: true })}
                        </motion.div>
                      );
                    })}
                  </motion.div>
                </div>
              ) : (
                <div className="uicb-fan-grid" onClick={closeNow}>
                  {items.map((it, i) => {
                    const focused = focus === it.id;
                    return (
                      <motion.div
                        key={it.id}
                        className={cn("uicb-rcard", focused && "uicb-rcard-focused")}
                        role="button"
                        tabIndex={0}
                        aria-pressed={focused ? "true" : "false"}
                        aria-label={`Card ${i + 1} of ${n}`}
                        ref={(el) => {
                          cardRefs.current[it.id] = el;
                        }}
                        style={{ borderRadius: 20, boxShadow: focused ? shadowLift : shadow }}
                        transition={t}
                        onClick={(e) => {
                          e.stopPropagation();
                          setFocus(focused ? null : it.id);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            setFocus(focused ? null : it.id);
                          }
                        }}
                      >
                        {face(it, { focused, inFan: true })}
                      </motion.div>
                    );
                  })}
                </div>
              )}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
