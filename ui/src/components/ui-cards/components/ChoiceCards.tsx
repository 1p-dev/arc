import { useState } from "react";

import { cn } from "@/lib/utils";

import AnsweredTag from "./AnsweredTag";
import Button from "./Button";
import { useFormField } from "./form-context-b";
import Image from "./Image";
import { type ActionRef, type CardState, childHost, type ComponentProps, type Tone } from "./props-b";
import { Icon, useRovingGroup } from "./shared-b";

/** The canon's CHOICE_CARD_FIELDS. */
export type ChoiceCardOption = {
  value: string;
  title: string;
  description?: string;
  image?: string;
  alt?: string;
  badge?: string;
  tone?: Tone;
  price?: string;
  meta?: string;
  icon?: string;
};

export type ChoiceCardsProps = {
  /** The group's accessible name ("Hosting plan"). */
  label?: string;
  /** Up to 12 rich options (MAX_CHOICE_CARDS); anything past the twelfth is not drawn. */
  options: ChoiceCardOption[];
  value?: string | string[] | null;
  onChange?: (value: string | string[]) => void;
  variant?: "multipleSelection" | "mutuallyExclusive";
  /** A fixed column count; by default the columns come from the container's width. */
  columns?: number;
  readOnly?: boolean;
  /** The primary action of the selection footer (DECISIONS 28). Without it the cards are a plain input for an enclosing FormFlow. */
  action?: ActionRef;
  chooseLabel?: string;
  /** Fewest and most picks, with multipleSelection. */
  min?: number;
  max?: number;
} & CardState;

const MAX_OPTIONS = 12;

function asList(v: ChoiceCardsProps["value"]): string[] {
  if (Array.isArray(v)) return v.filter((x) => typeof x === "string");
  return typeof v === "string" ? [v] : [];
}

/**
 * Rich options to pick from: one or several, manual activation, each item
 * drawing its own selection as a box-shadow ring (never a travelling element),
 * one tab stop with roving focus, Enter or Space picks. With an `action` the
 * cards declare themselves as a selector (DECISIONS 28): a footer names the
 * selection in words and carries the primary action, and the answered state
 * locks the group.
 */
export default function ChoiceCards(props: ComponentProps<ChoiceCardsProps>) {
  const { id, label, variant, columns, action, chooseLabel, min, max, answered, busy, readOnly, density } = props;
  const multiple = variant === "multipleSelection";
  const options = (Array.isArray(props.options) ? props.options : []).slice(0, MAX_OPTIONS);
  const controlled = props.value !== undefined;
  const [inner, setInner] = useState<string[]>(() => asList(props.value));
  const sel = controlled ? asList(props.value) : inner;
  const need = Math.max(min ?? 1, 1);
  const valid = multiple ? sel.length >= need && (max == null || sel.length <= max) : sel.length === 1;
  const { locked: formLocked, changed } = useFormField(id, {
    getValue: () => (multiple ? sel : (sel[0] ?? null)),
    blocking: () => (multiple ? sel.length > 0 && !valid : false),
    instant: !multiple,
  });
  const locked = Boolean(readOnly) || Boolean(answered) || formLocked;

  const emit = (next: string[]) => {
    if (!controlled) setInner(next);
    props.onChange?.(multiple ? next : (next[0] ?? ""));
    changed();
  };
  const pick = (v: string) => {
    if (locked) return;
    if (!multiple) {
      emit([v]);
      return;
    }
    if (sel.includes(v)) {
      emit(sel.filter((x) => x !== v));
      return;
    }
    if (max != null && sel.length >= max) return;
    emit([...sel, v]);
  };

  const ids = options.map((o) => o.value);
  const bind = useRovingGroup(ids, sel[0] ?? null, locked, pick);
  const titles = sel.map((v) => options.find((o) => o.value === v)?.title ?? v);

  let words: string;
  if (titles.length) {
    words = `Selected: ${titles.join(", ")}`;
    if (multiple && sel.length < need) words += ` · ${need - sel.length} more needed`;
  } else if (!multiple) {
    words = "Choose one";
  } else if (need > 1) {
    words = `Choose at least ${need}`;
  } else if (max != null) {
    words = `Choose up to ${max}`;
  } else {
    words = "Choose one or more";
  }

  const role = multiple ? "checkbox" : "radio";
  const style = columns ? ({ "--uicb-cols": Math.max(1, Math.floor(columns)) } as React.CSSProperties) : undefined;
  return (
    <div className="uicb-choices-wrap">
      <div className="uicb-choices" role={multiple ? "group" : "radiogroup"} aria-label={label} data-cols={columns ? "" : undefined} style={style}>
        {options.map((o) => {
          const selected = sel.includes(o.value);
          const b = bind(o.value);
          return (
            <div
              key={o.value}
              role={role}
              aria-checked={selected ? "true" : "false"}
              aria-disabled={locked ? "true" : "false"}
              className={cn("uicb-choice uicb-sel", locked && !selected && "uicb-choice-dim")}
              data-density={density === "compact" ? "compact" : undefined}
              tabIndex={b.tabIndex}
              ref={b.ref}
              onKeyDown={b.onKeyDown}
              onFocus={b.onFocus}
              onClick={() => pick(o.value)}
            >
              {o.image ? (
                <div className="uicb-choice-pic">
                  <Image {...childHost(props, `${o.value}-image`)} url={o.image} description={o.alt ?? ""} variant="largeFeature" />
                </div>
              ) : null}
              <span className="uicb-choice-title">
                {o.icon ? <Icon name={o.icon} size="sm" /> : null}
                {o.title}
              </span>
              {o.price ? <span className="uicb-choice-price uicb-tnum">{o.price}</span> : null}
              {o.description ? <span className="uicb-choice-desc">{o.description}</span> : null}
              {o.meta ? <span className="uicb-choice-meta">{o.meta}</span> : null}
              {o.badge ? (
                <span className="uicb-choice-corner">
                  <span className={cn("uicb-badge", o.tone && o.tone !== "neutral" && `uicb-badge-${o.tone}`)}>{o.badge}</span>
                </span>
              ) : null}
            </div>
          );
        })}
      </div>
      {action ? (
        <div className="uicb-foot">
          <span className="uicb-foot-text">
            {answered ? <AnsweredTag {...childHost(props, "answered")} label={typeof answered === "string" ? answered : undefined} /> : null}
            <span>{words}</span>
          </span>
          <span className="uicb-foot-actions">
            <Button
              {...childHost(props, "action")}
              variant="primary"
              label={chooseLabel ?? "Continue"}
              iconEnd="arrow-right"
              busy={busy}
              done={Boolean(answered)}
              disabled={!valid || locked}
              onClick={() => props.onAction({ name: action.event.name, context: { ...(action.event.context ?? {}), value: multiple ? sel : sel[0] } })}
            />
          </span>
        </div>
      ) : null}
    </div>
  );
}
