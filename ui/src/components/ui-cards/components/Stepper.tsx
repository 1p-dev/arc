import { Fragment } from "react";
import { motion } from "framer-motion";

import type { ComponentProps } from "./props-b";
import { ChromeIcon } from "./icons";
import { EASE, useReduce } from "./motion";

export type StepState = "todo" | "current" | "done" | "error";

/** The canon's STEP_FIELDS. */
export type StepperStep = { label: string; state?: StepState; description?: string };

export type StepperProps = {
  steps: StepperStep[];
  /** Zero-based index of the current step; steps before it are done, after it to do. A step's own `state` wins over it. */
  current?: number;
};

function stateOf(step: StepperStep, i: number, current: number | undefined): StepState {
  if (step.state) return step.state;
  if (current == null) return "todo";
  return current > i ? "done" : current === i ? "current" : "todo";
}

/**
 * Progress through named steps. Done nodes take a soft brand tint with a
 * tick, the current node a brand ring, upcoming nodes a hairline, an error a
 * danger ring with the alert mark; the lines between them fill in the
 * direction of travel. Never a filled black node (refused on 2026-10-07).
 */
export default function Stepper({ steps, current }: ComponentProps<StepperProps>) {
  const reduce = useReduce();
  const list = Array.isArray(steps) ? steps : [];
  const n = list.length;
  const states = list.map((s, i) => stateOf(s, i, current));
  const currentIndex = states.indexOf("current");
  const shown = currentIndex >= 0 ? currentIndex + 1 : Math.min(Math.max((current ?? 0) + 1, 1), Math.max(n, 1));
  return (
    <div className="uc-stepper" role="list" aria-label={`Step ${shown} of ${n}`}>
      {list.map((s, i) => {
        const state = states[i];
        const filled = state === "done" || state === "current" || state === "error" || states.slice(i).some((x) => x === "done");
        return (
          <Fragment key={`${i}:${s.label}`}>
            {i > 0 ? (
              <div className="uc-step-line" aria-hidden="true">
                <motion.i initial={false} animate={{ scaleX: filled ? 1 : 0 }} transition={{ duration: reduce ? 0 : 0.4, ease: EASE }} />
              </div>
            ) : null}
            <div
              role="listitem"
              className="uc-step"
              aria-current={state === "current" ? "step" : undefined}
              data-state={state}
            >
              <span className="uc-step-node">{state === "done" ? <ChromeIcon name="check" size="sm" /> : state === "error" ? <ChromeIcon name="triangle-alert" size="sm" /> : i + 1}</span>
              <span className="uc-step-label">{s.label}</span>
              {s.description ? <span className="uc-step-desc">{s.description}</span> : null}
              <span className="uc-sr">{state === "done" ? ", done" : state === "error" ? ", needs attention" : state === "todo" ? ", to do" : ""}</span>
            </div>
          </Fragment>
        );
      })}
    </div>
  );
}
