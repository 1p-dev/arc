import { Children, type KeyboardEvent, type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { animate } from "framer-motion";

import Button from "./Button";
import { type FormField, FormFlowContext, type FormFlowApi, RevealScope } from "./form-context-b";
import { type ActionRef, type CardState, childHost, type ComponentProps } from "./props-b";
import { SPRING_STEP, useReduce } from "./motion";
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
} & CardState;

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

/** Focus the field's first control that takes focus (a roving group's current item), else nothing. */
function focusField(field: FormField) {
  const root = field.element?.();
  if (!root) return;
  const target = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].find((el) => el.tabIndex >= 0 && !el.hasAttribute("disabled"));
  target?.focus();
}

/**
 * One step of the form. Every step stays mounted so the fields on it stay
 * registered: a required field on step 1 still holds the submit back on the
 * last step. A step out of view is hidden; the one leaving slides out under
 * the one arriving, inert and out of the accessibility tree, then hides.
 */
function FormStep({ active, dir, reduce, reveal, children }: { active: boolean; dir: number; reduce: boolean; reveal: () => void; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  // A step that stops being the current one is leaving from that very render,
  // so it is never committed hidden before its slide starts.
  const [drawnActive, setDrawnActive] = useState(active);
  const [leaving, setLeaving] = useState(false);
  if (drawnActive !== active) {
    setDrawnActive(active);
    setLeaving(!active);
  }
  const was = useRef(active);
  const travel = useRef({ dir, reduce });
  travel.current = { dir, reduce };
  // Keyed on `active` alone, so a later change of direction never stops a slide half way.
  useLayoutEffect(() => {
    if (was.current === active) return;
    was.current = active;
    const el = box.current;
    if (!el) return;
    const { dir: d, reduce: still } = travel.current;
    const off = (sign: number) => `${sign > 0 ? "" : "-"}110%`;
    const transition = still ? { duration: 0.12 } : SPRING_STEP;
    if (active) {
      const controls = animate(el, still ? { opacity: [0, 1] } : { opacity: [0, 1], x: [off(d), "0%"] }, transition);
      return () => controls.stop();
    }
    let live = true;
    const controls = animate(el, still ? { opacity: 0 } : { opacity: 0, x: off(-d) }, transition);
    void controls.then(() => {
      if (live) setLeaving(false);
    });
    return () => {
      live = false;
      controls.stop();
    };
  }, [active]);
  const out = !active;
  return (
    <div ref={box} className="uc-form-step" hidden={out && !leaving} aria-hidden={out ? true : undefined} {...(out ? { inert: "" } : {})}>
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
 * never disabled for a missing answer. Keyboard: Enter moves to the next step or submits, Escape skips when skipping is
 * allowed, Left and Right page outside a text input. Once the host says the
 * card is answered, Back and Skip leave and the primary turns into Done when
 * the form's own action answered it; the answered tag is the frame's
 * (chat/UiCardEntry.tsx). A form drawn answered (a reload, a second tab)
 * opens on its last step, where it was submitted; its values are the card's
 * data, which the host seeds.
 */
export default function FormFlow(props: ComponentProps<FormFlowProps>) {
  const { id, action, title, description, submitLabel, skipLabel, allowSkip, autoSubmit, answered, sending, readOnly, children } = props;
  // In flight: the gallery's flag, or the host sending the form's own action.
  const busy = props.busy === true || (sending !== undefined && sending === action.event.name);
  const reduce = useReduce();
  const pages = Children.toArray(children);
  const n = Math.max(pages.length, 1);
  // Answered before it was first drawn: show the step it was submitted from, with its Done.
  const [page, setPage] = useState(() => (answered !== undefined ? n - 1 : 0));
  const [dir, setDir] = useState(1);
  const [focusRequest, setFocusRequest] = useState<{ field: FormField; n: number } | null>(null);
  const current = Math.min(page, n - 1);
  const last = current === n - 1;
  const locked = readOnly || answered !== undefined;
  // The form's own action answered the card (a skip sends the same action): its primary shows Done.
  const answeredHere = answered !== undefined && answered === action.event.name;

  const fields = useRef(new Map<string, FormField>());
  const submitRef = useRef<() => void>(() => {});
  const api = useMemo<FormFlowApi>(
    () => ({
      locked,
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
    [locked, autoSubmit, n],
  );

  // Focus goes to the field brought forward once its step, tab and disclosure are drawn open.
  useEffect(() => {
    if (!focusRequest) return;
    const frame = requestAnimationFrame(() => focusField(focusRequest.field));
    return () => cancelAnimationFrame(frame);
  }, [focusRequest]);

  const go = (p: number) => {
    const next = Math.max(0, Math.min(p, n - 1));
    if (next === current) return;
    setDir(next > current ? 1 : -1);
    setPage(next);
  };
  const doSubmit = () => {
    if (locked || busy) return;
    const held = [...fields.current.values()].filter((f) => f.blocking?.()).sort(byDocumentOrder)[0];
    if (held) {
      held.reveal?.();
      setFocusRequest((last) => ({ field: held, n: (last?.n ?? 0) + 1 }));
      return;
    }
    const values: Record<string, unknown> = { ...(props.values ?? {}) };
    for (const [fieldId, field] of fields.current) {
      field.flush?.();
      if (field.getValue) {
        const v = field.getValue();
        if (v !== undefined) values[fieldId] = v;
      }
    }
    props.onAction({ name: action.event.name, context: { ...(action.event.context ?? {}), values } });
  };
  submitRef.current = doSubmit;
  const doSkip = () => {
    if (!allowSkip || locked || busy) return;
    props.onAction({ name: action.event.name, context: { ...(action.event.context ?? {}), skipped: true } });
  };
  const advance = () => (last ? doSubmit() : go(current + 1));

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (locked || e.defaultPrevented) return;
    const t = e.target as HTMLElement;
    const tag = t.tagName;
    const role = t.getAttribute("role") ?? "";
    const inText = tag === "INPUT" || tag === "TEXTAREA" || t.isContentEditable;
    if (e.key === "Enter" && !e.shiftKey) {
      if (INTERACTIVE.has(tag) || ["button", "radio", "checkbox", "link", "option", "slider"].includes(role) || (e.nativeEvent as unknown as { isComposing?: boolean }).isComposing) return;
      e.preventDefault();
      advance();
    } else if (e.key === "Escape" && allowSkip) {
      e.preventDefault();
      doSkip();
    } else if (e.key === "ArrowLeft" && n > 1 && current > 0 && !inText) {
      e.preventDefault();
      go(current - 1);
    } else if (e.key === "ArrowRight" && n > 1 && !last && !inText) {
      e.preventDefault();
      go(current + 1);
    }
  };

  const sub = n > 1 ? `Step ${current + 1} of ${n}` : undefined;
  const titleId = `${id}-title`;

  return (
    <FormFlowContext.Provider value={api}>
      <div className="uc-form" role="form" aria-labelledby={title ? titleId : undefined} aria-label={title ? undefined : "Form"} onKeyDown={onKeyDown} data-step={current}>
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
        <Measured dep={`${current}:${locked}`} className="uc-form-body">
          <div className="uc-form-stage">
            {pages.map((step, i) => (
              <FormStep key={i} active={i === current} dir={dir} reduce={reduce} reveal={() => go(i)}>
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
                label={last ? (submitLabel ?? "Submit") : "Continue"}
                iconEnd="arrow-right"
                busy={busy}
                done={answeredHere}
                readOnly={locked || busy}
                action={{ event: { name: last ? "submit" : "next" } }}
                onAction={advance}
              />
            </span>
          </div>
        </div>
      </div>
    </FormFlowContext.Provider>
  );
}
