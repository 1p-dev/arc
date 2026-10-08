import { Children, type KeyboardEvent, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";

import Button from "./Button";
import { type FormField, FormFlowContext, type FormFlowApi } from "./form-context-b";
import { type ActionRef, type CardState, childHost, type ComponentProps } from "./props-b";
import { SPRING_STEP, useReduce } from "./motion";
import { Measured } from "./shared-b";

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

/**
 * A form in header, body and footer rows. Only the body animates height
 * (measured, whole pixels); steps slide 110% in the direction of travel and
 * crossfade; the footer's buttons never move. Each direct child is one step.
 * Submit flushes staged vault captures, then emits every registered field's
 * value. Keyboard parity with UserPromptCard: Enter moves to the next step or
 * submits, Escape skips when skipping is allowed, Left and Right page outside
 * a text input. Once the host says the card is answered, Back and Skip leave
 * and the primary turns into Done when the form's own action answered it;
 * the answered tag is the frame's (chat/UiCardEntry.tsx). A form drawn
 * answered (a reload, a second tab) opens on its last step, where it was
 * submitted; its values are the card's data, which the host seeds.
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
  const [blockedIds, setBlockedIds] = useState<ReadonlySet<string>>(() => new Set());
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
          setBlockedIds((ids) => (ids.has(fieldId) ? new Set([...ids].filter((x) => x !== fieldId)) : ids));
        };
      },
      setBlocking: (fieldId, blocking) => {
        setBlockedIds((ids) => {
          if (ids.has(fieldId) === blocking) return ids;
          const next = new Set(ids);
          if (blocking) next.add(fieldId);
          else next.delete(fieldId);
          return next;
        });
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

  const canSubmit = !locked && !busy && blockedIds.size === 0;

  const go = (p: number) => {
    const next = Math.max(0, Math.min(p, n - 1));
    if (next === current) return;
    setDir(next > current ? 1 : -1);
    setPage(next);
  };
  const doSubmit = () => {
    if (locked || busy || [...fields.current.values()].some((f) => f.blocking?.())) return;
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

  const variants = {
    enter: (d: number) => (reduce ? { opacity: 0 } : { opacity: 0, x: `${d > 0 ? "" : "-"}110%` }),
    center: { opacity: 1, x: 0 },
    exit: (d: number) => (reduce ? { opacity: 0 } : { opacity: 0, x: `${d > 0 ? "-" : ""}110%` }),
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
              {description ? <p className="uc-form-sub">{description}</p> : null}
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
            <AnimatePresence mode="sync" initial={false} custom={dir}>
              <motion.div key={current} className="uc-form-step" custom={dir} variants={variants} initial="enter" animate="center" exit="exit" transition={reduce ? { duration: 0.12 } : SPRING_STEP}>
                {pages[current]}
              </motion.div>
            </AnimatePresence>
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
                readOnly={last ? !canSubmit : locked || busy}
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
