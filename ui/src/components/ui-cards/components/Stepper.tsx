import { Fragment, useRef } from "react";
import { motion } from "framer-motion";

import { readStepProgress } from "../host/canon";
import type { ComponentProps } from "./props-b";
import { Spinner } from "./Button";
import { ChromeIcon } from "./icons";
import { EASE, useOnScreen, useReduce } from "./motion";

export type StepState = "todo" | "current" | "done" | "error";

/** The canon's STEP_FIELDS. */
export type StepperStep = { label: string; state?: StepState; description?: string };

export type StepperProps = {
  steps: StepperStep[];
  /** Zero-based index of the current step; steps before it are done, after it to do. A step's own `state` wins over it. */
  current?: number;
  /** Across the card (the default) or down it as a checklist (DECISIONS 67). */
  direction?: "horizontal" | "vertical";
  /** The share done, from 0 to 1, drawn as a thin bar above the steps; read by the canon's `readStepProgress`. */
  progress?: number;
};

function stateOf(step: StepperStep, i: number, current: number | undefined): StepState {
  if (step.state) return step.state;
  if (current == null) return "todo";
  return current > i ? "done" : current === i ? "current" : "todo";
}

/** What a screen reader hears after a step's label. */
function spoken(state: StepState): string {
  return state === "done" ? ", done" : state === "error" ? ", needs attention" : state === "todo" ? ", to do" : "";
}

/**
 * The demo's status bar: a 6 px muted track filled from the start in the brand
 * colour. The fill is one compositor transform that eases to a new share in
 * CSS when ui_update moves it (instant under reduced motion), and draws at rest
 * on first sight.
 */
function ProgressBar({ share, label }: { share: number; label: string }) {
  const percent = Math.round(share * 100);
  return (
    <div className="uc-stepbar" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
      <i style={{ transform: `scaleX(${share})` }} />
    </div>
  );
}

/**
 * Progress through named steps. Across the card (the default): done nodes take
 * a soft brand tint with a tick, the current node a brand ring, upcoming nodes
 * a hairline, an error a danger ring with the alert mark; the lines between
 * them fill in the direction of travel. Never a filled black node (refused on
 * 2026-10-07).
 *
 * Down the card (`direction: "vertical"`, DECISIONS 67) it is the demo's status
 * checklist: a green tick for a step done, the current step's ring in the info
 * colour around the demo's spinner (DECISIONS 69: the cards' one spinner, Button's,
 * at the demo's 10 px), the steps to come muted. The spinner turns only while
 * its card is busy (the pill bound to the card's state, the one thing a card
 * carries that says the work is running) and the steps are live on screen in a
 * visible tab: the list carries `data-live` for the second and motion.css stops
 * the arc for either, so a settled card draws the same arc standing still. With
 * `progress` the demo's thin bar sits above the steps in either direction.
 */
export default function Stepper({ steps, current, direction, progress, live }: ComponentProps<StepperProps>) {
  const reduce = useReduce();
  const listRef = useRef<HTMLDivElement>(null);
  const list = Array.isArray(steps) ? steps : [];
  const n = list.length;
  const states = list.map((s, i) => stateOf(s, i, current));
  const currentIndex = states.indexOf("current");
  const shown = currentIndex >= 0 ? currentIndex + 1 : Math.min(Math.max((current ?? 0) + 1, 1), Math.max(n, 1));
  const name = `Step ${shown} of ${n}`;
  const share = readStepProgress(progress);
  const turning = useOnScreen(listRef, direction === "vertical" && live && states.includes("current"));

  const steplist =
    direction === "vertical" ? (
      <div ref={listRef} className="uc-steplist" role="list" aria-label={name} data-live={turning ? "true" : undefined}>
        {list.map((s, i) => {
          const state = states[i];
          return (
            <div key={`${i}:${s.label}`} role="listitem" className="uc-steplist-item" aria-current={state === "current" ? "step" : undefined} data-state={state}>
              <span className="uc-steplist-mark uc-round" aria-hidden="true">
                {state === "done" ? <ChromeIcon name="check" size="sm" /> : state === "error" ? <ChromeIcon name="triangle-alert" size="sm" /> : state === "current" ? <Spinner size="xs" /> : null}
              </span>
              <span className="uc-steplist-text">
                <span className="uc-steplist-label">{s.label}</span>
                {s.description ? <span className="uc-steplist-desc">{s.description}</span> : null}
              </span>
              <span className="uc-sr">{spoken(state)}</span>
            </div>
          );
        })}
      </div>
    ) : (
      <div className="uc-stepper" role="list" aria-label={name}>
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
              <div role="listitem" className="uc-step" aria-current={state === "current" ? "step" : undefined} data-state={state}>
                <span className="uc-step-node">{state === "done" ? <ChromeIcon name="check" size="sm" /> : state === "error" ? <ChromeIcon name="triangle-alert" size="sm" /> : i + 1}</span>
                <span className="uc-step-label">{s.label}</span>
                {s.description ? <span className="uc-step-desc">{s.description}</span> : null}
                <span className="uc-sr">{spoken(state)}</span>
              </div>
            </Fragment>
          );
        })}
      </div>
    );

  if (share === null) return steplist;
  return (
    <div className="uc-stepper-box" data-direction={direction === "vertical" ? "vertical" : "horizontal"}>
      <ProgressBar share={share} label={name} />
      {steplist}
    </div>
  );
}
