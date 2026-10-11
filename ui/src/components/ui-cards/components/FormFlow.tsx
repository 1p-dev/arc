import { Children, type KeyboardEvent, type MutableRefObject, type ReactNode, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import Button from "./Button";
import { FormDraftContext, type FormField, FormFlowContext, type FormFlowApi, FormHeldContext, RevealScope } from "./form-context-b";
import { type ActionRef, type CardState, childHost, type ComponentProps } from "./props-b";
import { SPRING_STEP, fromNow, springTiming, useReduce } from "./motion";
import { Measured } from "./shared-b";
import { InlineMarkdown } from "./Text";

export type FormFlowProps = {
  /** The submit action; a skip emits the same action with `skipped: true` in its context. */
  action: ActionRef;
  title?: string;
  description?: string;
  submitLabel?: string;
  skipLabel?: string;
  allowSkip?: boolean;
  /** With one step holding one single-click field (a confirm, one choice), the pick submits at once. */
  autoSubmit?: boolean;
  /** Bound values the host already holds; the registered fields' values are merged over them on submit. */
  values?: Record<string, unknown>;
  /** A title per step, in the order of the children (DECISIONS 67): the head's line says it after the count. */
  steps?: Array<{ title?: string }>;
} & CardState;

/** Step `i`'s title, when the card gave it one with words in it. */
function stepTitle(steps: FormFlowProps["steps"], i: number): string | undefined {
  const title = Array.isArray(steps) ? steps[i]?.title : undefined;
  return typeof title === "string" && title.trim() ? title : undefined;
}

const INTERACTIVE = new Set(["BUTTON", "A", "TEXTAREA", "SELECT"]);

const FOCUSABLE = 'input:not([type="hidden"]), textarea, select, button, [tabindex]';

/** Fields in the order the person reads them; a field not drawn yet keeps its registration order, after the rest. */
function byDocumentOrder(a: FormField, b: FormField): number {
  const x = a.element?.() ?? null;
  const y = b.element?.() ?? null;
  if (!x || !y) return x ? -1 : y ? 1 : 0;
  if (x === y) return 0;
  return x.compareDocumentPosition(y) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
}

/** The first control in `root` that takes focus now (a roving group's current item), skipping hidden and inert panels. */
function firstFocusable(root: HTMLElement): HTMLElement | undefined {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].find((el) => el.tabIndex >= 0 && !el.hasAttribute("disabled") && !el.closest("[hidden], [inert]"));
}

/** Whether the field is drawn inside `scope` (a step). */
function within(scope: HTMLElement | null | undefined, field: FormField): boolean {
  const el = field.element?.() ?? null;
  return Boolean(scope && el && scope.contains(el));
}

/**
 * Where focus is wanted: a field the form held, or the first control of the step a key moved to. `now`: the move
 * was made by a key, so focus lands in the commit that draws it (DECISIONS 51); otherwise a frame later.
 */
type FocusRequest = { n: number; field?: FormField; step?: number; now: boolean };

/**
 * One step of the form. Every step stays mounted so the fields on it stay
 * registered: a required field on step 1 still holds the submit back on the
 * last step. A step out of view is hidden; the one leaving slides out under
 * the one arriving, inert and out of the accessibility tree, then hides. A
 * keyboard move (`instant`, DECISIONS 51) slides nothing: the arriving step
 * is in place and the leaving one hidden in the same commit.
 */
function FormStep({
  active,
  dir,
  reduce,
  instant,
  reveal,
  steps,
  index,
  title,
  children,
}: {
  active: boolean;
  dir: number;
  reduce: boolean;
  instant: boolean;
  reveal: () => void;
  /** The form's step elements by index: which step a field sits on, and where a keyboard move puts focus. */
  steps: MutableRefObject<(HTMLDivElement | null)[]>;
  index: number;
  /** The step's name, when the card gave one: the step is then a group named by it. */
  title?: string;
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement | null>(null);
  const setBox = useCallback(
    (element: HTMLDivElement | null) => {
      box.current = element;
      steps.current[index] = element;
    },
    [steps, index],
  );
  // A step that stops being the current one is leaving from that very render,
  // so it is never committed hidden before its slide starts; one left by a key is hidden at once.
  const [drawnActive, setDrawnActive] = useState(active);
  const [leaving, setLeaving] = useState(false);
  if (drawnActive !== active) {
    setDrawnActive(active);
    setLeaving(!active && !instant);
  }
  const was = useRef(active);
  const travel = useRef({ dir, reduce, instant });
  travel.current = { dir, reduce, instant };
  // The slide is a Web Animation of opacity and transform, run by the compositor: the step's own style is set to where
  // it ends (as Motion left it), so nothing of the slide stays on it. Keyed on `active` alone, so a later change of
  // direction never stops a slide half way.
  useLayoutEffect(() => {
    if (was.current === active) return;
    was.current = active;
    const el = box.current;
    if (!el) return;
    const { dir: d, reduce: still, instant: now } = travel.current;
    const off = (sign: number) => `translateX(${sign > 0 ? "" : "-"}110%)`;
    // Where the step is drawn now, at rest or where a slide it was making stopped: where a leaving step starts from.
    const { opacity, transform } = getComputedStyle(el);
    const keyframes: PropertyIndexedKeyframes = { opacity: active ? ["0", "1"] : [opacity, "0"] };
    if (!still) keyframes.transform = active ? [off(d), "none"] : [transform, off(-d)];
    el.style.opacity = active ? "1" : "0";
    // A key's move is drawn in place before the frame paints, at rest.
    if (now) el.style.transform = "none";
    else if (!still) el.style.transform = active ? "none" : off(-d);
    if (now) return;
    if (typeof el.animate !== "function") {
      if (!active) setLeaving(false);
      return;
    }
    let live = true;
    const slide = fromNow(el.animate(keyframes, still ? { duration: 120, easing: "ease-out" } : springTiming(SPRING_STEP)));
    if (!active) {
      slide.finished.then(
        () => live && setLeaving(false),
        () => undefined,
      );
    }
    return () => {
      live = false;
      // A slide stopped half way stays where it is, as Motion stopped one: a step that turns back starts from there.
      try {
        if (slide.playState === "running") slide.commitStyles();
      } catch {
        // A step no longer drawn keeps nothing.
      }
      slide.cancel();
    };
  }, [active]);
  const out = !active;
  return (
    <div
      ref={setBox}
      className="uc-form-step"
      role={title ? "group" : undefined}
      aria-label={title}
      hidden={out && !leaving}
      aria-hidden={out ? true : undefined}
      {...(out ? { inert: "" } : {})}
    >
      <RevealScope reveal={reveal}>{children}</RevealScope>
    </div>
  );
}

/**
 * A form in header, body and footer rows. Only the body animates height
 * (measured, whole pixels); steps slide 110% in the direction of travel and
 * crossfade; the footer's buttons never move. Each direct child is one step.
 * Submit flushes staged vault captures, then emits every registered field's
 * value. Every field of the form is registered wherever it sits (another
 * step, another tab, a closed disclosure); a submit held back by one sends
 * nothing, brings the first such field forward and focuses it, so Submit is
 * never disabled for a missing answer. A step holds its own way forward the
 * same way: Continue, Enter and the right arrow move on only when no field on
 * the step holds, and focus goes to the first one that does (DECISIONS 43),
 * which says why under itself ("Required", or its own failing check) until it
 * is filled or the form moves on: a required field draws no mark of its own.
 *
 * The head's line counts the steps and names the one showing when the card
 * gave its steps titles (`steps`, DECISIONS 67): "Step 1 of 3 · Account", as
 * the demo's form head; a titled step is a group named by its title.
 *
 * Keys: Enter moves to the next step or submits, Escape skips when skipping
 * is allowed, Left and Right page outside a text input. A keyboard move does
 * not animate (DECISIONS 51): the step changes at once, the body takes its
 * height at once, and when the key was pressed inside the step, focus lands
 * on the arriving step's first control in the same commit, so nothing typed
 * after Enter is lost. Continue and Back, pressed with the pointer, slide.
 * While the card is open its step is kept in the card's draft (FormDraftContext),
 * so a remount or a reload opens the form where it was.
 * Once the host says the
 * card is answered, Back and Skip leave and the primary turns into Done when
 * the form's own action answered it, and every field reads its answer back
 * as plain text (field.tsx), as the demo reads an answered form back; the
 * answered tag is the frame's
 * (chat/UiCardEntry.tsx). A form drawn answered (a reload, a second tab)
 * opens on its last step, where it was submitted; its values are the card's
 * data, which the host seeds.
 */
export default function FormFlow(props: ComponentProps<FormFlowProps>) {
  const { id, action, title, description, submitLabel, skipLabel, allowSkip, autoSubmit, answered, sending, readOnly, steps, children } = props;
  // In flight: the gallery's flag, or the host sending the form's own action.
  const busy = props.busy === true || (sending !== undefined && sending === action.event.name);
  const reduce = useReduce();
  const pages = Children.toArray(children);
  const n = Math.max(pages.length, 1);
  // Answered before it was first drawn: show the step it was submitted from, with its Done. Open, the step the
  // card's draft holds (a remount when the layout crossed the phone width, a reload), else the first.
  const draft = useContext(FormDraftContext);
  const [page, setPage] = useState(() => (answered !== undefined ? n - 1 : Math.min(draft?.step(id) ?? 0, n - 1)));
  const [dir, setDir] = useState(1);
  const [focusRequest, setFocusRequest] = useState<FocusRequest | null>(null);
  // The field the form last stopped on: it says so under itself until it is filled or the form moves on.
  const [heldId, setHeldId] = useState<string | null>(null);
  const current = Math.min(page, n - 1);
  const last = current === n - 1;
  // The last step, and so a one-step form, is the submit: its button says what sending does, the card's own label or
  // "Send"; "Continue" is only ever the word for moving to a next step (fixes-4: a one-step form said "Continue").
  const submitText = typeof submitLabel === "string" && submitLabel.trim() ? submitLabel : "Send";
  const locked = readOnly || answered !== undefined;
  // The form's own action answered the card (a skip sends the same action): its primary shows Done.
  const answeredHere = answered !== undefined && answered === action.event.name;

  const fields = useRef(new Map<string, FormField>());
  const submitRef = useRef<() => void>(() => {});
  const api = useMemo<FormFlowApi>(
    () => ({
      locked,
      answered: answered !== undefined,
      register: (fieldId, field) => {
        fields.current.set(fieldId, field);
        return () => {
          if (fields.current.get(fieldId) === field) fields.current.delete(fieldId);
        };
      },
      changed: (fieldId) => {
        const field = fields.current.get(fieldId);
        if (autoSubmit && n === 1 && fields.current.size === 1 && field?.instant) {
          // The field's own state commits first; the submit reads it after.
          setTimeout(() => submitRef.current(), 0);
        }
      },
    }),
    [locked, answered, autoSubmit, n],
  );

  // The step goes into the card's draft as it changes, while the form can still be answered.
  useEffect(() => {
    if (!locked) draft?.saveStep(id, current);
  }, [draft, id, current, locked]);

  const formEl = useRef<HTMLDivElement>(null);
  const stepEls = useRef<(HTMLDivElement | null)[]>([]);

  const placeFocus = (request: FocusRequest) => {
    const form = formEl.current;
    const active = document.activeElement;
    // Someone who put focus somewhere else meanwhile keeps their place.
    if (!form || (active && active !== document.body && !form.contains(active))) return;
    if (request.field) {
      const root = request.field.element?.();
      if (root) firstFocusable(root)?.focus();
      return;
    }
    const step = request.step === undefined ? null : stepEls.current[request.step];
    if (!step || (active && step.contains(active))) return;
    // A step with nothing to fill (a review) hands focus to the primary, where Enter goes on.
    (firstFocusable(step) ?? form.querySelector<HTMLElement>('.uc-form-foot [data-variant="primary"]:not([disabled])'))?.focus();
  };
  // A keyboard move's focus lands in the commit that drew the step, before anything else can be typed.
  useLayoutEffect(() => {
    if (focusRequest?.now) placeFocus(focusRequest);
  }, [focusRequest]);
  // A pointer's: once the field's step, tab and disclosure are drawn open, a frame later.
  useEffect(() => {
    if (!focusRequest || focusRequest.now) return;
    const frame = requestAnimationFrame(() => placeFocus(focusRequest));
    return () => cancelAnimationFrame(frame);
  }, [focusRequest]);

  // True while a key press is being handled: a move it makes (directly, or by bringing a held field forward) is instant.
  const byKey = useRef(false);
  // The last move was a keyboard one: its step and the body's height change at once (DECISIONS 51).
  const [instant, setInstant] = useState(false);
  const requestFocus = (request: Omit<FocusRequest, "n" | "now">) => {
    // Read now: the updater runs at render, after the key press is over.
    const now = byKey.current;
    setFocusRequest((prev) => ({ ...request, now, n: (prev?.n ?? 0) + 1 }));
  };
  /** Move to step `p`; `follow` (a key pressed inside the leaving step) takes focus along to the arriving one. */
  const go = (p: number, follow = false) => {
    const next = Math.max(0, Math.min(p, n - 1));
    if (next === current) return;
    setInstant(byKey.current);
    setDir(next > current ? 1 : -1);
    setPage(next);
    setHeldId(null);
    if (follow) requestFocus({ step: next });
  };
  /** The first field in reading order that holds, on step `step` or anywhere in the form. */
  const firstHeld = (step?: number): [string, FormField] | undefined => {
    const scope = step === undefined ? undefined : stepEls.current[step];
    return [...fields.current.entries()].filter(([, f]) => f.blocking?.() && (step === undefined || within(scope, f))).sort(([, a], [, b]) => byDocumentOrder(a, b))[0];
  };
  /** Stop on a field that holds: bring it forward (its step, tab, disclosure), have it say why, and focus it once drawn. */
  const hold = ([fieldId, field]: [string, FormField]) => {
    field.reveal?.();
    // Held by a key, the line it draws takes its room at once, as a key's move does (DECISIONS 51).
    setInstant(byKey.current);
    setHeldId(fieldId);
    requestFocus({ field });
  };
  const doSubmit = () => {
    if (locked || busy) return;
    const held = firstHeld();
    if (held) {
      hold(held);
      return;
    }
    setHeldId(null);
    const values: Record<string, unknown> = { ...(props.values ?? {}) };
    for (const [fieldId, field] of fields.current) {
      field.flush?.();
      if (field.getValue) {
        const v = field.getValue();
        if (v !== undefined) values[fieldId] = v;
      }
    }
    draft?.clear();
    props.onAction({ name: action.event.name, context: { ...(action.event.context ?? {}), values } });
  };
  submitRef.current = doSubmit;
  const doSkip = () => {
    if (!allowSkip || locked || busy) return;
    draft?.clear();
    props.onAction({ name: action.event.name, context: { ...(action.event.context ?? {}), skipped: true } });
  };
  /** Continue, or submit on the last step; a field on this step that holds keeps the form here. */
  const advance = (follow = false) => {
    if (locked || busy) return;
    if (last) {
      doSubmit();
      return;
    }
    const held = firstHeld(current);
    if (held) {
      hold(held);
      return;
    }
    go(current + 1, follow);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (locked || e.defaultPrevented) return;
    byKey.current = true;
    try {
      handleKey(e);
    } finally {
      byKey.current = false;
    }
  };
  const handleKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const t = e.target as HTMLElement;
    const tag = t.tagName;
    const role = t.getAttribute("role") ?? "";
    const inText = tag === "INPUT" || tag === "TEXTAREA" || t.isContentEditable;
    // Pressed inside the step that is showing: a move takes focus along to the arriving step.
    const follow = stepEls.current[current]?.contains(t) ?? false;
    if (e.key === "Enter" && !e.shiftKey) {
      if (INTERACTIVE.has(tag) || ["button", "radio", "checkbox", "link", "option", "slider"].includes(role) || (e.nativeEvent as unknown as { isComposing?: boolean }).isComposing) return;
      e.preventDefault();
      advance(follow);
    } else if (e.key === "Escape" && allowSkip) {
      e.preventDefault();
      doSkip();
    } else if (e.key === "ArrowLeft" && n > 1 && current > 0 && !inText) {
      e.preventDefault();
      go(current - 1, follow);
    } else if (e.key === "ArrowRight" && n > 1 && !last && !inText) {
      e.preventDefault();
      advance(follow);
    }
  };

  // "Step 1 of 3 · Account": the count, then the step's name when the card gave one, as the demo's form head.
  const named = stepTitle(steps, current);
  const sub = n > 1 ? `Step ${current + 1} of ${n}${named ? ` · ${named}` : ""}` : undefined;
  const titleId = `${id}-title`;

  return (
    <FormFlowContext.Provider value={api}>
      <FormHeldContext.Provider value={heldId}>
      <div
        ref={formEl}
        className="uc-form"
        role="form"
        aria-labelledby={title ? titleId : undefined}
        aria-label={title ? undefined : "Form"}
        onKeyDown={onKeyDown}
        // The pointer's changes spring again: `instant` says the last change came from a key.
        onPointerDown={() => setInstant(false)}
        data-step={current}
      >
        <div className="uc-form-head-row">
          {title || sub || description ? (
          <div className="uc-form-head">
            <div>
              {title ? (
                <p className="uc-form-title" id={titleId}>
                  {title}
                </p>
              ) : null}
              {sub ? <p className="uc-form-sub">{sub}</p> : null}
              {description ? (
                <p className="uc-form-sub">
                  <InlineMarkdown source={description} />
                </p>
              ) : null}
            </div>
          </div>
          ) : null}
          {n > 1 ? (
            <div className="uc-form-progress" aria-hidden="true">
              {pages.map((_, i) => (
                <div key={i} className="uc-form-progress-bar">
                  <i style={{ transform: `scaleX(${i <= current ? 1 : 0})` }} />
                </div>
              ))}
            </div>
          ) : null}
        </div>
        <Measured dep={`${current}:${locked}`} className="uc-form-body" still={instant}>
          <div className="uc-form-stage">
            {pages.map((step, i) => (
              <FormStep key={i} index={i} steps={stepEls} title={stepTitle(steps, i)} active={i === current} dir={dir} reduce={reduce} instant={instant} reveal={() => go(i)}>
                {step}
              </FormStep>
            ))}
          </div>
        </Measured>
        <div className="uc-form-foot">
          <div className="uc-foot">
            <span className="uc-foot-text">
              {n > 1 ? <Button {...childHost(props, "back")} variant="borderless" label="Back" icon="chevron-left" readOnly={current === 0 || locked || busy} action={{ event: { name: "back" } }} onAction={() => go(current - 1)} /> : null}
            </span>
            <span className="uc-foot-actions">
              {allowSkip ? <Button {...childHost(props, "skip")} variant="borderless" label={skipLabel ?? "Skip"} readOnly={locked || busy} action={{ event: { name: "skip" } }} onAction={doSkip} /> : null}
              <Button
                {...childHost(props, "submit")}
                variant="primary"
                label={last ? submitText : "Continue"}
                iconEnd="arrow-right"
                busy={busy}
                done={answeredHere}
                readOnly={locked || busy}
                action={{ event: { name: last ? "submit" : "next" } }}
                onAction={() => advance()}
              />
            </span>
          </div>
        </div>
      </div>
      </FormHeldContext.Provider>
    </FormFlowContext.Provider>
  );
}
