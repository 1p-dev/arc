import { Children, type KeyboardEvent, useId, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";

import AnsweredTag from "./AnsweredTag";
import Button from "./Button";
import { type FormField, FormFlowContext, type FormFlowApi } from "./form-context-b";
import { type ActionRef, childHost, type ComponentProps } from "./props-b";
import { Icon, Measured, SPRING_STEP, useReduce } from "./shared-b";

export type FormCheck = { ok: boolean; message: string };

export type FormFlowProps = {
  title?: string;
  subtitle?: string;
  /** The step names shown as "Step n of N · name"; each direct child is one step. */
  steps?: string[];
  /** Checks the host has already resolved from `{ condition, message }`; a failing one is shown inline and holds the submit. */
  checks?: FormCheck[];
  submit: ActionRef;
  skip?: ActionRef;
  submitLabel?: string;
  nextLabel?: string;
  backLabel?: string;
  skipLabel?: string;
  /** Bound field values the host already holds; merged under the registered fields' values on submit. */
  values?: Record<string, unknown>;
  answered?: boolean | string;
  busy?: boolean;
};

const INTERACTIVE = new Set(["BUTTON", "A", "TEXTAREA", "SELECT"]);

/**
 * A form in header, body and footer rows. Only the body animates height
 * (measured, whole pixels); steps slide 110% in the direction of travel and
 * crossfade; the footer's buttons never move. Submit flushes staged vault
 * captures, then emits every registered field's value. Keyboard: Enter moves
 * to the next step or submits, Escape skips when a skip action exists, and
 * Left or Right page outside a text input, as UserPromptCard does.
 */
export default function FormFlow(props: ComponentProps<FormFlowProps>) {
  const { id, title, subtitle, steps, checks, submit, skip, submitLabel, nextLabel, backLabel, skipLabel, answered, busy, readOnly, children } = props;
  const reduce = useReduce();
  const titleId = useId();
  const pages = Children.toArray(children);
  const n = Math.max(pages.length, 1);
  const [page, setPage] = useState(0);
  const [dir, setDir] = useState(1);
  const current = Math.min(page, n - 1);
  const last = current === n - 1;
  const locked = readOnly || Boolean(answered);
  const failing = (checks ?? []).filter((c) => c && !c.ok);
  const canSubmit = !locked && !busy && failing.length === 0;

  const fields = useRef(new Map<string, FormField>());
  const api = useMemo<FormFlowApi>(
    () => ({
      locked,
      register: (fieldId, field) => {
        fields.current.set(fieldId, field);
        return () => {
          if (fields.current.get(fieldId) === field) fields.current.delete(fieldId);
        };
      },
    }),
    [locked],
  );

  const go = (p: number) => {
    const next = Math.max(0, Math.min(p, n - 1));
    if (next === current) return;
    setDir(next > current ? 1 : -1);
    setPage(next);
  };
  const doSubmit = () => {
    if (!canSubmit) return;
    const values: Record<string, unknown> = { ...(props.values ?? {}) };
    for (const [fieldId, field] of fields.current) {
      field.flush?.();
      if (field.getValue) {
        const v = field.getValue();
        if (v !== undefined) values[fieldId] = v;
      }
    }
    props.onAction({ name: submit.event.name, context: { ...(submit.event.context ?? {}), values } });
  };
  const doSkip = () => {
    if (!skip || locked || busy) return;
    props.onAction(skip.event);
  };
  const advance = () => (last ? doSubmit() : go(current + 1));

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (locked || e.defaultPrevented) return;
    const t = e.target as HTMLElement;
    const tag = t.tagName;
    const role = t.getAttribute("role") ?? "";
    const inText = tag === "INPUT" || tag === "TEXTAREA" || t.isContentEditable;
    if (e.key === "Enter" && !e.shiftKey) {
      if (INTERACTIVE.has(tag) || ["button", "radio", "checkbox", "link", "option"].includes(role) || (e.nativeEvent as unknown as { isComposing?: boolean }).isComposing) return;
      e.preventDefault();
      advance();
    } else if (e.key === "Escape" && skip) {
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
  const stepName = steps?.[current];
  const sub = n > 1 ? `Step ${current + 1} of ${n}${stepName ? ` · ${stepName}` : ""}` : subtitle;

  return (
    <FormFlowContext.Provider value={api}>
      <div className="uicb-form" role="form" aria-labelledby={title ? titleId : undefined} aria-label={title ? undefined : "Form"} onKeyDown={onKeyDown} data-step={current}>
        <div className="uicb-form-head-row">
          <div className="uicb-form-head">
            <div>
              {title ? (
                <p className="uicb-form-title" id={titleId}>
                  {title}
                </p>
              ) : null}
              {sub ? <p className="uicb-form-sub">{sub}</p> : null}
              {n > 1 && subtitle ? <p className="uicb-form-sub">{subtitle}</p> : null}
            </div>
            {answered ? <AnsweredTag {...childHost(props, "answered")} label={typeof answered === "string" ? answered : undefined} /> : null}
          </div>
          {n > 1 ? (
            <div className="uicb-steps-dots" aria-hidden="true">
              {pages.map((_, i) => (
                <div key={i} className="uicb-seg-line">
                  <i style={{ transform: `scaleX(${i <= current ? 1 : 0})` }} />
                </div>
              ))}
            </div>
          ) : null}
        </div>
        <Measured dep={`${current}:${locked}`} className="uicb-form-body">
          <div className="uicb-form-stage">
            <AnimatePresence mode="sync" initial={false} custom={dir}>
              <motion.div key={current} className="uicb-form-step" custom={dir} variants={variants} initial="enter" animate="center" exit="exit" transition={reduce ? { duration: 0.12 } : SPRING_STEP}>
                {pages[current]}
              </motion.div>
            </AnimatePresence>
          </div>
          <ul className="uicb-checks" aria-live="polite">
            {failing.map((c, i) => (
              <li key={`${i}:${c.message}`} className="uicb-check">
                <Icon name="flag" size="sm" />
                <span>{c.message}</span>
              </li>
            ))}
          </ul>
        </Measured>
        <div className="uicb-form-foot">
          <div className="uicb-foot">
            <span className="uicb-foot-text">
              {n > 1 ? <Button {...childHost(props, "back")} tone="ghost" icon="chevron-left" label={backLabel ?? "Back"} disabled={current === 0 || locked || busy} onClick={() => go(current - 1)} /> : null}
            </span>
            <span className="uicb-foot-actions">
              {skip ? <Button {...childHost(props, "skip")} tone="ghost" label={skipLabel ?? "Skip"} disabled={locked || busy} onClick={doSkip} /> : null}
              <Button
                {...childHost(props, "submit")}
                tone="primary"
                iconEnd="arrow-right"
                label={last ? (submitLabel ?? "Submit") : (nextLabel ?? "Continue")}
                busy={busy}
                done={Boolean(answered)}
                disabled={last ? !canSubmit : locked || busy}
                onClick={advance}
              />
            </span>
          </div>
        </div>
      </div>
    </FormFlowContext.Provider>
  );
}
