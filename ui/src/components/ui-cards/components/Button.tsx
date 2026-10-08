/**
 * Button: the Dynamic Island recipe from the demo. One pill sized by its
 * content; the content is keyed by state (idle, busy, done) and crossfades
 * with a 2 to 3 px rise, never a scale or a blur on text; the pill's own
 * resize is a bounce-0 spring; press feedback is a brightness shift. Busy and
 * done swap only the leading glyph (spinner, tick) and keep the label, so the
 * card's words stay in the user's language and the pill barely changes width.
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
import { AnimatePresence, motion, useIsPresent, type HTMLMotionProps } from "framer-motion";
import type { ButtonHTMLAttributes, ReactNode } from "react";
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
function Pill(props: HTMLMotionProps<"button">) {
  const present = useIsPresent();
  return <motion.button {...props} aria-hidden={present ? undefined : true} tabIndex={present ? undefined : -1} />;
}

/** The content keyed by state: the copy crossfading out is hidden, so the button's name is read once. */
function Content(props: HTMLMotionProps<"span">) {
  const present = useIsPresent();
  return <motion.span {...props} aria-hidden={present ? undefined : true} />;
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
  const enter = reduce ? { opacity: 0 } : { opacity: 0, y: 3 };
  const exit = reduce ? { opacity: 0 } : { opacity: 0, y: -3 };
  return (
    <AnimatePresence initial={false}>
      {leaves ? null : (
        <Pill
          key="button"
          type="button"
          className="uc-btn uc-btn-measured" data-view="Button"
          data-variant={variantOf(variant)}
          data-tone={toneOf(tone)}
          data-size={size === "sm" ? "sm" : undefined}
          data-done={isDone ? "true" : undefined}
          aria-busy={isBusy ? "true" : undefined}
          aria-label={name}
          title={failing[0]?.message ?? accessibility?.description}
          disabled={disabled}
          onClick={press}
          style={{ ...weightStyle(weight), borderRadius: 999 }}
          layout
          exit={{ opacity: 0, transition: { duration: reduce ? 0 : 0.15, ease: EASE } }}
          transition={reduce ? { duration: 0 } : { layout: { type: "spring", visualDuration: 0.28, bounce: 0 } }}
        >
          <AnimatePresence mode="sync" initial={false}>
            <Content key={state} className="uc-btn-inner" layout="position" initial={enter} animate={{ opacity: 1, y: 0 }} exit={exit} transition={{ duration: 0.16, ease: EASE }}>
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
