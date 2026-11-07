/**
 * Button: the Dynamic Island recipe from the demo. One pill sized by its
 * content; the content is keyed by state (idle, busy, done) and swaps with a
 * wipe; the pill's own resize is a bounce-0 spring; press feedback is a
 * brightness shift. Busy and done swap only the leading glyph (spinner, tick)
 * and keep the label, so the card's words stay in the user's language and the
 * pill barely changes width.
 *
 * The glyphs never fade, never scale and never sit on a fractional pixel (the
 * operator saw the label shake, shimmer and settle a pixel late on the
 * hotels card's Book, 2026-10-08; the demo's Btn was fixed the same day,
 * DEMO-LOG "The measured button, later the same day", and this is its
 * construction). The label is laid out once in its own 20 px clip window
 * anchored to the pill's end, opaque throughout. The pill's width is the
 * label's rounded up to a whole pixel plus the padding, and a change of
 * width is animated on the main thread, written as a whole pixel every frame
 * and snapped to its target once within a pixel, so the last animated frame
 * is the settled one. A change of state or label is a 20 px roll inside the
 * window (the old label up and out, the new one up and in) in whole-pixel
 * steps over 180 ms. No layout projection, no WAAPI, no opacity on glyphs, no
 * will-change: nothing is promoted, so Windows keeps ClearType on the text
 * all the way. Reduced motion swaps at once. A weighted button takes its
 * width from its row and keeps its window centred in the flow.
 *
 * What the button shows never waits on a Motion animation finishing. On the
 * live chat page frames came hundreds of milliseconds apart around an
 * answer, and a Motion exit and a Motion target were seen to stop there for
 * good: an answered form kept "Submit" drawn over "Done" and its Back beside
 * it (private-repo/1p/plans/ui-cards/). So a roll and a width move are
 * landed on a timer as well as on their last frame (`LAND_MS`): the leaving
 * label goes and the new one sits in its window whatever the frames did.
 *
 * The plain button (`PlainButton`) is a separate component with no motion:
 * the demo's shared `.btn` rules broke the plain ones twice (DEMO-LOG), so
 * the measured grid lives only on the measured one.
 *
 * When the card locks (the host's `answered`), the button whose action
 * answered it turns into Done (the tick, the word, the success fill; the word
 * is the button's `doneLabel` when it names one, "Sent" for an email) and
 * every other button leaves with a short fade, as the demo's primary did
 * (private-repo/1p/plans/ui-cards/sections/06-look-and-motion.md, locking): out of reach at once
 * (`data-leaving`: disabled, aria-hidden, out of the tab order), faded by CSS
 * (styles/motion.css) and unmounted on a timer, with no presence exit to
 * wait on. A card drawn locked never draws it. An answer the
 * transcript cannot name (`answered: true`) leaves no button behind; the
 * answered tag says it.
 */
import { motion } from "framer-motion";
import { animatePillWidth, pillPadding, pillWidth, rollFrame } from "./pill";
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { CardChangedContext } from "../host/live-sync";
import { iconFor, iconLabel } from "./icons";
import { EASE, tween, useReduce } from "./motion";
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
  /** What the button reads as once its press answers the card ("Sent"), in place of "Done". */
  doneLabel?: string;
  /** What the button reads as once the person has changed a field from what the card drew ("Review changes"). */
  changedLabel?: string;
  /** The path of the field for the person's notes on this press: no change for changedLabel, and needed while nothing else changed. */
  notes?: string;
  /** The small 28 px pill for secondary actions inside rows. Not an agent prop. */
  size?: "sm" | "md";
}

function variantOf(value: unknown): ButtonVariant {
  return value === "primary" || value === "borderless" ? value : "default";
}

/**
 * An SVG stroke rotating inside a static wrapper, so the squircle clip never applies to the moving layer: the demo's
 * spinner, 14 px in a button and `xs` (the demo's `.spin-wrap.xs`, 10 px) in a status card's current phase.
 */
export function Spinner({ size }: { size?: "xs" } = {}) {
  return (
    <span className="uc-spin" data-size={size} aria-hidden="true">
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

/** When a roll and a width move are landed whatever Motion's frames did; the roll's own frames take 180 ms. */
const LAND_MS = 450;
/** When a button leaving a locked card is unmounted: its 150 ms CSS fade (styles/motion.css), and a margin. */
const LEAVE_MS = 240;

/** A translate the roll writes: none at rest, so nothing is left on the label once it lands. */
function lift(y: number): string {
  return y === 0 ? "none" : `translateY(${y}px)`;
}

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
  doneLabel,
  changedLabel,
  notes,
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
  const disabled = readOnly || isBusy || isDone || failing.length > 0 || busy === true || leaves;
  const hasShorthand = label !== undefined || icon !== undefined || iconEnd !== undefined;
  // Its changed label once the person has changed a field: the press is the same, its words say what it now does.
  // The press's own notes (`notes`) are no change: what the person wrote there leaves the label as it is.
  const edits = useContext(CardChangedContext);
  const notesPath = typeof notes === "string" ? notes : undefined;
  const changedOther = edits.changed.some((path) => path !== notesPath);
  const changedWord = changedOther && typeof changedLabel === "string" && changedLabel ? changedLabel : undefined;
  // With nothing else changed the notes are needed: the press is held back, the notes field marked and focused, as a
  // form holds its submit on an empty required field.
  const notesText = notesPath ? edits.value(notesPath) : undefined;
  const notesNeeded = notesPath !== undefined && !changedOther && !(typeof notesText === "string" && notesText.trim() !== "");
  const content = isDone ? <span>{typeof doneLabel === "string" && doneLabel ? doneLabel : "Done"}</span> : changedWord ? <span>{changedWord}</span> : (child ?? children ?? (label !== undefined ? <span>{label}</span> : null));
  const name = isDone ? undefined : (accessibility?.label ?? (content === null && hasShorthand ? iconLabel((icon ?? iconEnd) as string) : undefined));
  const press = () => {
    if (disabled) return;
    if (!event || typeof event.name !== "string") return;
    if (notesNeeded) {
      edits.hold(edits.fieldOf(notesPath!) ?? null);
      return;
    }
    edits.hold(null);
    onAction(event);
  };
  const weighted = weightStyle(weight) !== undefined;
  const lead = isBusy ? <Spinner /> : isDone ? <SuccessTick reduce={reduce} /> : <Glyph name={icon} />;
  const face = (
    <>
      {lead}
      {content}
      {iconEnd && state === "idle" ? (
        <span className="uc-btn-end">
          <Glyph name={iconEnd} />
        </span>
      ) : null}
    </>
  );
  // What rolls: the state, and the label within a state (a footer's Continue becoming Connect).
  const key = `${state}:${isDone ? "" : (changedWord ?? label ?? "")}`;
  const pill = useRef<HTMLButtonElement | null>(null);
  const current = useRef<HTMLSpanElement | null>(null);
  const outgoing = useRef<HTMLSpanElement | null>(null);
  const stopWidth = useRef<() => void>(() => {});
  const previous = useRef<{ key: string; face: ReactNode }>({ key, face });
  const [leaving, setLeaving] = useState<ReactNode>(null);
  const padding = pillPadding(size);
  // The pill's width from the current label, held as a whole pixel at rest, moved in whole pixels.
  const fit = useCallback(
    (animated: boolean) => {
      const el = pill.current;
      const inner = current.current;
      if (!el || !inner || weighted) return;
      const to = pillWidth(inner.getBoundingClientRect().width, padding);
      const from = parseInt(el.style.width, 10) || to;
      stopWidth.current();
      stopWidth.current = animatePillWidth(el, from, to, !animated || reduce);
    },
    [weighted, reduce, padding],
  );
  // Sized as it is drawn: on mount, and when a button that left a locked card comes back with a withdrawn answer.
  const holdPill = useCallback(
    (el: HTMLButtonElement | null) => {
      pill.current = el;
      if (el) fit(false);
    },
    [fit],
  );
  useLayoutEffect(() => {
    fit(false);
    let on = true;
    void document.fonts?.ready.then(() => {
      if (on) fit(false);
    });
    return () => {
      on = false;
      stopWidth.current();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // A change of state or label: the old face stays to leave, the new one starts 20 px below its window, both roll up.
  useLayoutEffect(() => {
    if (previous.current.key === key) {
      previous.current = { key, face };
      return;
    }
    const before = previous.current.face;
    previous.current = { key, face };
    if (reduce) {
      setLeaving(null);
      fit(false);
      return;
    }
    setLeaving(before);
    // The window's label element stays the same across states (only its content changes).
    const label = current.current;
    if (label) label.style.transform = lift(20);
    fit(true);
    const done = () => {
      if (label) label.style.transform = "none";
      setLeaving(null);
    };
    const roll = tween(20, 0, {
      duration: 0.18,
      ease: EASE,
      onUpdate: (value) => {
        const y = rollFrame(value);
        if (label) label.style.transform = lift(y);
        if (outgoing.current) outgoing.current.style.transform = lift(y - 20);
      },
      onComplete: done,
    });
    // Landed whatever the frames did: the roll's end, and the width's.
    const land = setTimeout(() => {
      roll.stop();
      stopWidth.current();
      done();
    }, LAND_MS);
    return () => {
      clearTimeout(land);
      roll.stop();
      if (label) label.style.transform = "none";
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  // Leaving a locked card: out of reach at once, faded by CSS, then unmounted. A card drawn locked never draws it.
  const [gone, setGone] = useState(leaves);
  useEffect(() => {
    if (!leaves) {
      setGone(false);
      return;
    }
    const timer = setTimeout(() => setGone(true), reduce ? 0 : LEAVE_MS);
    return () => clearTimeout(timer);
  }, [leaves, reduce]);
  if (leaves && gone) return null;
  return (
    <button
      ref={holdPill}
      type="button"
      className="uc-btn uc-btn-measured" data-view="Button"
      data-variant={variantOf(variant)}
      data-tone={toneOf(tone)}
      data-size={size === "sm" ? "sm" : undefined}
      data-done={isDone ? "true" : undefined}
      data-weighted={weighted ? "true" : undefined}
      data-leaving={leaves ? "" : undefined}
      aria-hidden={leaves ? true : undefined}
      tabIndex={leaves ? -1 : undefined}
      aria-busy={isBusy ? "true" : undefined}
      aria-label={name}
      title={failing[0]?.message ?? accessibility?.description}
      disabled={disabled}
      onClick={press}
      style={{ ...weightStyle(weight), borderRadius: 999 }}
    >
      {leaving !== null ? (
        <span className="uc-btn-face" aria-hidden="true">
          <span className="uc-btn-inner" ref={outgoing}>
            {leaving}
          </span>
        </span>
      ) : null}
      <span className="uc-btn-face">
        <span className="uc-btn-inner" ref={current}>
          {face}
        </span>
      </span>
    </button>
  );
}
