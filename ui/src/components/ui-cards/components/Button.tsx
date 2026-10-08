/**
 * Button: the Dynamic Island recipe from the demo. One pill sized by its
 * content; the content is keyed by state (idle, busy, done) and swaps with a
 * wipe; the pill's own resize is a bounce-0 spring; press feedback is a
 * brightness shift. Busy and done swap only the leading glyph (spinner, tick)
 * and keep the label, so the card's words stay in the user's language and the
 * pill barely changes width.
 *
 * The glyphs never move and never fade (the operator saw the label shake,
 * shimmer and settle a pixel late on the hotels card's Book, 2026-10-08).
 * Each state's content is laid out once, at the pill's left padding, and
 * never transformed: the swap is a clip wipe, each label fully opaque on the
 * pill's own fill, so Windows keeps ClearType on it all the way. The pill's
 * width is the content's, rounded up to a whole pixel, and a change of width
 * is animated in whole pixels written to the DOM every frame, so the last
 * frame is the settled state exactly. There is no layout projection (it
 * scaled the pill and counter-scaled the label every frame) and no opacity or
 * rise on the text. A weighted button takes its width from its row and keeps
 * its content centred.
 *
 * The plain button (`PlainButton`) is a separate component with no motion:
 * the demo's shared `.btn` rules broke the plain ones twice (DEMO-LOG), so
 * the measured grid lives only on the measured one.
 *
 * When the card locks (the host's `answered`), the button whose action
 * answered it turns into Done (the tick, the word, the success fill) and
 * every other button leaves with a short fade, as the demo's primary did
 * (planning/ui-cards/MOTION-AND-SURFACES.md, locking). An answer the
 * transcript cannot name (`answered: true`) leaves no button behind; the
 * answered tag says it.
 */
import { AnimatePresence, animate, motion, useIsPresent, type HTMLMotionProps } from "framer-motion";
import { useCallback, useLayoutEffect, useRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import { iconFor, iconLabel } from "./icons";
import { EASE, useReduce } from "./motion";
import { failingChecks, toneOf, weightStyle, type ActionRef, type CheckResult, type ComponentProps, type Tone } from "./types";

export type ButtonVariant = "default" | "primary" | "borderless";

export interface ButtonProps {
  /** The compiled child, rendered by the host (a Text, an Icon or a Row of them). */
  child?: ReactNode;
  action: ActionRef;
  variant?: ButtonVariant;
  tone?: Tone;
  busy?: boolean;
  checks?: CheckResult[];
  /** The shorthand, when the host hands it over uncompiled. */
  label?: string;
  icon?: string;
  iconEnd?: string;
  /** Set by the host or a parent (a FormFlow after its submit lands): the tick. Not an agent prop. */
  done?: boolean;
  /** The small 28 px pill for secondary actions inside rows. Not an agent prop. */
  size?: "sm" | "md";
}

function variantOf(value: unknown): ButtonVariant {
  return value === "primary" || value === "borderless" ? value : "default";
}

/** An SVG stroke rotating inside a static wrapper, so the squircle clip never applies to the moving layer. */
export function Spinner() {
  return (
    <span className="uc-spin" aria-hidden="true">
      <svg viewBox="0 0 16 16" fill="none">
        <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeDasharray="28" strokeDashoffset="10" />
      </svg>
    </span>
  );
}

/** The tick drawn in once, 250 ms. */
export function SuccessTick({ reduce }: { reduce: boolean }) {
  return (
    <svg viewBox="0 0 24 24" className="uc-icon" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <motion.path d="M20 6 9 17l-5-5" initial={reduce ? false : { pathLength: 0 }} animate={{ pathLength: 1 }} transition={{ duration: 0.25, ease: EASE }} />
    </svg>
  );
}

/** The pill: on its way out (a card that locked) it leaves the accessibility tree and the tab order at once. */
function Pill({ pillRef, ...props }: HTMLMotionProps<"button"> & { pillRef?: (el: HTMLButtonElement | null) => void }) {
  const present = useIsPresent();
  return <motion.button {...props} ref={pillRef} aria-hidden={present ? undefined : true} tabIndex={present ? undefined : -1} />;
}

/** The content keyed by state: the copy wiping out is hidden, so the button's name is read once; the one present is measured. */
function Content({ measure, ...props }: HTMLMotionProps<"span"> & { measure: (el: HTMLSpanElement | null) => void }) {
  const present = useIsPresent();
  return <motion.span {...props} ref={present ? measure : undefined} aria-hidden={present ? undefined : true} />;
}

/** The pill's width for its content: the content and the padding either side, rounded up to a whole pixel. */
export function pillWidth(content: number, padding: number): number {
  return Math.ceil(content + 2 * padding - 0.01);
}

/**
 * Moves the pill's width from one whole pixel count to another, writing whole
 * pixels every frame: the content is anchored at the left padding, so it moves
 * in whole pixels with the pill's edge or not at all, and the last frame is the
 * settled width. Returns a stop function. With `instant` it only writes the end.
 */
export function animatePillWidth(el: HTMLElement, from: number, to: number, instant: boolean): () => void {
  if (instant || from === to) {
    el.style.width = `${to}px`;
    return () => {};
  }
  const controls = animate(from, to, {
    type: "spring",
    visualDuration: 0.25,
    bounce: 0,
    onUpdate: (value) => {
      el.style.width = `${Math.round(value)}px`;
    },
    onComplete: () => {
      el.style.width = `${to}px`;
    },
  });
  return () => {
    controls.stop();
    el.style.width = `${to}px`;
  };
}

/** The wipe each state's content enters and leaves by: a clip, never a fade or a move of the glyphs. */
const WIPE_IN = { clipPath: "inset(100% 0% 0% 0%)" };
const WIPE_SHOWN = { clipPath: "inset(0% 0% 0% 0%)" };
const WIPE_OUT = { clipPath: "inset(0% 0% 100% 0%)" };

function Glyph({ name, size }: { name: string | undefined; size?: "sm" }) {
  const Icon = typeof name === "string" ? iconFor(name) : null;
  if (!Icon) return null;
  return <Icon className="uc-icon" data-size={size} aria-hidden="true" strokeWidth={2} />;
}

export interface PlainButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  label?: string;
  icon?: string;
  iconEnd?: string;
  variant?: ButtonVariant;
  tone?: Tone;
  size?: "sm" | "md";
  children?: ReactNode;
}

/** A plain pill that flows with its siblings; no state machinery, no motion. */
export function PlainButton({ label, icon, iconEnd, variant, tone, size, className, children, type, ...rest }: PlainButtonProps) {
  const name = rest["aria-label"] ?? (label === undefined && children === undefined && (icon ?? iconEnd) ? iconLabel((icon ?? iconEnd) as string) : undefined);
  return (
    <button
      {...rest}
      type={type ?? "button"}
      className={className ? `uc-btn ${className}` : "uc-btn"}
      data-variant={variantOf(variant)}
      data-tone={toneOf(tone)}
      data-size={size === "sm" ? "sm" : undefined}
      aria-label={name}
    >
      <Glyph name={icon} />
      {children ?? (label !== undefined ? <span>{label}</span> : null)}
      {iconEnd ? (
        <span className="uc-btn-end">
          <Glyph name={iconEnd} />
        </span>
      ) : null}
    </button>
  );
}

export default function Button({
  child,
  action,
  variant,
  tone,
  busy,
  checks,
  label,
  icon,
  iconEnd,
  done,
  size,
  children,
  accessibility,
  weight,
  onAction,
  readOnly,
  live,
  answered,
  sending,
}: ComponentProps<ButtonProps>) {
  const reduce = useReduce();
  const failing = failingChecks(checks);
  const event = action?.event;
  // The card is locked: the button that answered it stays as Done, every other one leaves.
  const answeredHere = answered !== undefined && (done === true || (typeof answered === "string" && event?.name === answered));
  const leaves = answered !== undefined && !answeredHere;
  // Busy when the card says so, or while the host sends this button's press.
  const isBusy = (busy === true || (sending !== undefined && event?.name === sending)) && live && !answeredHere;
  const isDone = (done === true || answeredHere) && !isBusy;
  const state = isBusy ? "busy" : isDone ? "done" : "idle";
  const disabled = readOnly || isBusy || isDone || failing.length > 0 || busy === true;
  const hasShorthand = label !== undefined || icon !== undefined || iconEnd !== undefined;
  const content = isDone ? <span>Done</span> : (child ?? children ?? (label !== undefined ? <span>{label}</span> : null));
  const name = isDone ? undefined : (accessibility?.label ?? (content === null && hasShorthand ? iconLabel((icon ?? iconEnd) as string) : undefined));
  const press = () => {
    if (disabled) return;
    if (!event || typeof event.name !== "string") return;
    onAction(event);
  };
  const weighted = weightStyle(weight) !== undefined;
  const pill = useRef<HTMLButtonElement | null>(null);
  const width = useRef<number | null>(null);
  const stop = useRef<() => void>(() => {});
  const shown = useRef<HTMLSpanElement | null>(null);
  // The present content's natural width sets the pill's: rounded up, moved in whole pixels (animatePillWidth).
  const fit = useCallback(
    (instant: boolean) => {
      const el = pill.current;
      const inner = shown.current;
      if (!el || !inner || weighted) return;
      const target = pillWidth(inner.getBoundingClientRect().width, inner.offsetLeft);
      if (width.current === target) return;
      const from = width.current;
      width.current = target;
      stop.current();
      stop.current = animatePillWidth(el, from ?? target, target, instant || from === null || reduce);
    },
    [weighted, reduce],
  );
  const measure = useCallback((el: HTMLSpanElement | null) => {
    shown.current = el;
  }, []);
  const holdPill = useCallback((el: HTMLButtonElement | null) => {
    pill.current = el;
  }, []);
  useLayoutEffect(() => fit(false));
  // A late font or a label the host changes in place resizes the content: follow it without a move.
  useLayoutEffect(() => {
    const inner = shown.current;
    if (!inner || weighted || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => fit(true));
    observer.observe(inner);
    return () => observer.disconnect();
  }, [state, fit, weighted]);
  useLayoutEffect(() => () => stop.current(), []);
  const wipe = reduce ? { duration: 0 } : { duration: 0.16, ease: EASE };
  return (
    <AnimatePresence initial={false}>
      {leaves ? null : (
        <Pill
          key="button"
          pillRef={holdPill}
          type="button"
          className="uc-btn uc-btn-measured" data-view="Button"
          data-variant={variantOf(variant)}
          data-tone={toneOf(tone)}
          data-size={size === "sm" ? "sm" : undefined}
          data-done={isDone ? "true" : undefined}
          data-weighted={weighted ? "true" : undefined}
          aria-busy={isBusy ? "true" : undefined}
          aria-label={name}
          title={failing[0]?.message ?? accessibility?.description}
          disabled={disabled}
          onClick={press}
          style={{ ...weightStyle(weight), borderRadius: 999 }}
          exit={{ opacity: 0, transition: { duration: reduce ? 0 : 0.15, ease: EASE } }}
        >
          <AnimatePresence mode="sync" initial={false}>
            <Content key={state} measure={measure} className="uc-btn-inner" initial={WIPE_IN} animate={WIPE_SHOWN} exit={WIPE_OUT} transition={wipe}>
              {isBusy ? <Spinner /> : isDone ? <SuccessTick reduce={reduce} /> : <Glyph name={icon} />}
              {content}
              {iconEnd && state === "idle" ? (
                <span className="uc-btn-end">
                  <Glyph name={iconEnd} />
                </span>
              ) : null}
            </Content>
          </AnimatePresence>
        </Pill>
      )}
    </AnimatePresence>
  );
}
