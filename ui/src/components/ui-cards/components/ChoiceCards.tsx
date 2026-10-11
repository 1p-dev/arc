import { Children, useState, type ReactNode } from "react";

import Button from "./Button";
import { useFormField } from "./form-context-b";
import Image, { PicturesOpen } from "./Image";
import { type ActionRef, type CardState, childHost, type ComponentProps, type Tone } from "./props-b";
import Icon from "./Icon";
import { ChromeIcon } from "./icons";
import { SPRING_DETAIL } from "./motion";
import { useHeightReveal } from "./reveal";
import { useRovingGroup } from "./roving";
import { weightStyle } from "./types";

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
  /**
   * The rich options, every one drawn. The canon holds their count to the cap at the gate, written or bound
   * (`checkBoundLists`), so a longer list is refused with what to show instead; the view cuts nothing, where it once
   * drew twelve and dropped the rest without a word (steering round 32: 5 of 17 packing items).
   */
  options: ChoiceCardOption[];
  value?: string | string[] | null;
  onChange?: (value: string | string[]) => void;
  variant?: "multipleSelection" | "mutuallyExclusive";
  /**
   * A fixed column count; by default the columns come from the container's width. One column is a list:
   * each option is drawn as a row, its picture a thumbnail at the start and its price at the end, the way
   * the list recipes draw their rows (DECISIONS 44; the demo's flights and hotels).
   */
  columns?: number;
  readOnly?: boolean;
  /** The primary action of the selection footer (DECISIONS 28). Without it the cards are a plain input for an enclosing FormFlow. */
  action?: ActionRef;
  chooseLabel?: string;
  /** The footer's words until something is picked ("Select a stay to book"), in place of "Choose one". */
  prompt?: string;
  /**
   * A one-tap question (DECISIONS 67, amending 28): the tap on an option answers with `action` at once, and there is no
   * footer, as the demo's question does. The canon allows it only for one pick on a card with no other input.
   */
  autoSubmit?: boolean;
  /**
   * `"columns"`: a button under each column of the table above it (DECISIONS 67, the demo's compare), one per option in
   * the last of `columns` equal columns (the table's own count, its label column among them), each press answering with
   * `action` and that option. The canon allows it only for one pick on a card with no other input.
   */
  layout?: "columns";
  /** Fewest and most picks, with multipleSelection. */
  min?: number;
  max?: number;
  /**
   * The rendered row template child, one per option in the options' order (the canon's `children`): each is
   * drawn inside its option in place of the option's own fields, so a selector can draw any row (the flights
   * grid); the option keeps its value, its title for the footer, its ring, its tick and its keys.
   */
  children?: React.ReactNode;
  /**
   * The rendered row detail (DECISIONS 67, the canon's `detail`), one per option in the options' order: the picked row's
   * unfolds under its words (the demo's places: a place's hours, its Menu, Map and Call) and folds away when another row
   * is picked, the picked one is pressed again, or the card is answered (DECISIONS 69, as the demo folds it; a reopened
   * card shows it again on the picked row). Rows only.
   */
  detail?: ReactNode;
  /** The common share of a Row (the compare's pick under its option columns). */
  weight?: number;
} & CardState;

/**
 * A row's detail: open under the picked row, its height a measured 270 ms spring with no bounce (reveal.ts), instant
 * under reduced motion, nothing moving at rest; closed, it is out of the tab order and the accessibility tree. A click
 * on its words stays there (the row is not picked again, so the detail does not fold); a control in it is its own.
 * `hold`: the fold is the answer's (DECISIONS 69), so the card shrinks under a thread the person did not touch; its top
 * is kept where it is on screen through the fold, and nothing above the card moves. A row with nothing to open (a place
 * with no hours and no links) draws no detail, so picking it grows nothing under it (DECISIONS 79, components.css).
 */
function RowDetail({ open, hold, children }: { open: boolean; hold: boolean; children: ReactNode }) {
  const { box, inner, collapsed } = useHeightReveal(open, SPRING_DETAIL.visualDuration, hold);
  return (
    <div
      ref={box}
      className="uc-detail"
      data-collapsed={collapsed ? "true" : undefined}
      aria-hidden={open ? undefined : "true"}
      onClick={(event) => event.stopPropagation()}
    >
      <div ref={inner} className="uc-detail-inner">
        {children}
      </div>
    </div>
  );
}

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
 * locks the group. With `autoSubmit` a single pick is a one-tap question
 * (DECISIONS 67): the tap answers, and there is no footer. With `layout:
 * "columns"` each option is a button under its column of the table above, and
 * a press answers. A row's `detail` unfolds under the picked row (DECISIONS
 * 67): the demo's places, a place's hours and its Menu, Map and Call. With `columns: 1` the options are rows: the thumbnail, the
 * title with its badge, the meta line and the description, the price at the
 * end; a row with no picture draws no box, its text taking the width (DECISIONS
 * 73); when several may be picked, each row starts with a tick
 * circle, filled when the row is picked (a checklist: the demo's status
 * rows). As cards, an option's badge has a top line of its own (the demo's
 * Recommended, an idea's kind), then the title, the meta line (a stay's area,
 * an idea's time), the price and the description; the badge never sits over
 * the title, where the corner badge ran over long ones. With a row template child each option draws its slot of it
 * instead of its own fields (the flights grid); a key or a click on a control
 * inside a slot (a Fare rules toggle, a link) stays that control's.
 */
/** A price that opens with its figure ("£5 a month", "£15/month"): the figure, then what follows it. */
const PRICE_FIGURE = /^\s*([£$€¥]?\s?\d[\d.,]*)(\s.*|\/.*)$/;

/**
 * A price as the demo's question draws it: the figure at the price's size and what follows it ("a month") small and
 * muted. A price that does not open with a figure, or is only a figure, is drawn whole.
 */
function Price({ text }: { text: string }) {
  const match = PRICE_FIGURE.exec(text);
  return (
    <span className="uc-choice-price uc-tnum">
      {match ? (
        <>
          {match[1]}
          <small>{match[2]}</small>
        </>
      ) : (
        text
      )}
    </span>
  );
}

export default function ChoiceCards(props: ComponentProps<ChoiceCardsProps>) {
  const { id, label, variant, columns, action, chooseLabel, prompt, min, max, autoSubmit, layout, answered, sending, busy, readOnly, density, weight } = props;
  const multiple = variant === "multipleSelection";
  const underColumns = layout === "columns";
  // A one-tap question, or a button under each column, answers on the pick and draws no footer; a multi-pick, or a
  // choice with no action, keeps it.
  const oneTap = (autoSubmit === true || underColumns) && action !== undefined && !multiple;
  const options = Array.isArray(props.options) ? props.options : [];
  const controlled = props.value !== undefined;
  const [inner, setInner] = useState<string[]>(() => asList(props.value));
  const sel = controlled ? asList(props.value) : inner;
  const need = Math.max(min ?? 1, 1);
  const valid = multiple ? sel.length >= need && (max == null || sel.length <= max) : sel.length === 1;
  const { locked: formLocked, changed, ref: fieldRef } = useFormField(id, {
    getValue: () => (multiple ? sel : (sel[0] ?? null)),
    blocking: () => (multiple ? sel.length > 0 && !valid : false),
    instant: !multiple,
  });
  // While its answer is on its way a one-tap question takes no second pick; the pick's ring is the feedback, no spinner.
  const answering = oneTap && sending !== undefined && sending === action.event.name;
  const locked = Boolean(readOnly) || answered !== undefined || formLocked || answering;
  // A row's detail: open under the one row picked, unless the person folded it by pressing that row again, and folded
  // once the card is answered, as the demo folds it (DECISIONS 69); a reopen shows it again on the picked row.
  const details = Children.toArray(props.detail);
  const [folded, setFolded] = useState<string | null>(null);
  const settled = answered !== undefined;
  const opened = !multiple && !settled && sel[0] !== undefined && sel[0] !== folded ? sel[0] : null;

  const emit = (next: string[]) => {
    if (!controlled) setInner(next);
    props.onChange?.(multiple ? next : (next[0] ?? ""));
    changed();
  };
  const pick = (v: string) => {
    if (locked) return;
    if (!multiple) {
      // Pressing the picked row again folds its detail, or unfolds it again; a new pick opens its own.
      setFolded(details.length > 0 && v === sel[0] && folded !== v ? v : null);
      emit([v]);
      // The tap is the answer: the same event and value the footer's action would send.
      if (oneTap) props.onAction({ name: action.event.name, context: { ...(action.event.context ?? {}), value: v } });
      return;
    }
    if (sel.includes(v)) {
      emit(sel.filter((x) => x !== v));
      return;
    }
    if (max != null && sel.length >= max) return;
    emit([...sel, v]);
  };

  // A row template child: one rendered slot per option, drawn in place of the option's own fields.
  const slots = Children.toArray(props.children);
  const ids = options.map((o) => o.value);
  const bind = useRovingGroup(ids, sel[0] ?? null, locked, pick);
  const titles = sel.map((v) => options.find((o) => o.value === v)?.title ?? v);

  let words: string;
  if (titles.length) {
    words = `Selected: ${titles.join(", ")}`;
    if (multiple && sel.length < need) words += ` · ${need - sel.length} more needed`;
  } else if (typeof prompt === "string" && prompt.trim()) {
    words = prompt.trim();
  } else if (!multiple) {
    words = "Choose one";
  } else if (need > 1) {
    words = `Choose at least ${need}`;
  } else if (max != null) {
    words = `Choose up to ${max}`;
  } else {
    words = "Choose one or more";
  }

  const cols = columns ? Math.max(1, Math.floor(columns)) : undefined;
  // Nothing to choose from (a list the data left out), or nothing to answer under a table's columns (a recipe used for a
  // card to read drops its pick's action, DECISIONS 68): an empty box, which draws nothing, nor does a heading over it
  // or the table's row that held the buttons (components.css).
  if (!options.length || (underColumns && !action)) return <div ref={fieldRef} className="uc-choices-wrap" />;
  if (underColumns) {
    // A button under each column of the table above: the options fill the last of the table's columns, the first ones
    // (its row labels) left empty, each button saying what it picks to a screen reader ("Choose Kestrel EV"). The
    // chosen one turns into Done once the card is answered and the others leave, as a card's buttons do when it locks.
    const count = Math.max(options.length, cols ?? options.length);
    const word = typeof chooseLabel === "string" && chooseLabel.trim() ? chooseLabel.trim() : "Choose";
    return (
      <div ref={fieldRef} className="uc-choices-wrap" data-layout="columns" style={weightStyle(weight)}>
        <div
          className="uc-choices"
          role="group"
          aria-label={label}
          data-layout="columns"
          data-density={density === "compact" ? "compact" : undefined}
          style={{ "--uc-cols": count } as React.CSSProperties}
        >
          {Array.from({ length: count - options.length }, (_, index) => (
            <span key={`lead-${index}`} aria-hidden="true" />
          ))}
          {options.map((o) => {
            const chosen = sel[0] === o.value;
            return (
              <span key={o.value} className="uc-choice-cell">
                <Button
                  {...childHost(props, `${o.value}-choose`)}
                  answered={answered === undefined ? undefined : chosen ? answered : true}
                  done={chosen && answered !== undefined ? true : undefined}
                  sending={chosen ? sending : undefined}
                  readOnly={locked}
                  action={action}
                  variant={chosen ? "primary" : "default"}
                  label={word}
                  accessibility={{ label: `${word} ${o.title}` }}
                  onAction={() => pick(o.value)}
                />
              </span>
            );
          })}
        </div>
      </div>
    );
  }

  const role = multiple ? "checkbox" : "radio";
  const rows = cols === 1;
  const pictured = options.some((o) => Boolean(o.image));
  const style = cols ? ({ "--uc-cols": cols } as React.CSSProperties) : undefined;
  return (
    <div ref={fieldRef} className="uc-choices-wrap" style={weightStyle(weight)}>
      {/* A picture in an option opens the lightbox on a click; the option keeps Tab, the arrows and Enter. */}
      <PicturesOpen value="pointer">
      <div className="uc-choices" role={multiple ? "group" : "radiogroup"} aria-label={label} data-cols={cols ? "" : undefined} style={style}>
        {options.map((o, index) => {
          const selected = sel.includes(o.value);
          const slot = slots[index];
          const b = bind(o.value);
          const badge = o.badge ? (
            <span className="uc-badge" data-tone={o.tone && o.tone !== "neutral" ? o.tone : undefined}>
              {o.badge}
            </span>
          ) : null;
          const title = (
            <span className="uc-choice-title">
              {o.icon ? <Icon {...childHost(props, `${o.value}-icon`)} name={o.icon} size="sm" /> : null}
              {o.title}
            </span>
          );
          return (
            <div
              key={o.value}
              role={role}
              aria-checked={selected ? "true" : "false"}
              aria-disabled={locked ? "true" : "false"}
              className="uc-choice uc-sel"
              data-layout={rows ? "row" : undefined}
              data-density={density === "compact" ? "compact" : undefined}
              tabIndex={b.tabIndex}
              ref={b.ref}
              onKeyDown={(event) => {
                // A key on a control inside the option (a Fare rules toggle, a link) is that control's.
                if (event.target === event.currentTarget) b.onKeyDown(event);
              }}
              onFocus={b.onFocus}
              onClick={(event) => {
                // A link or a button inside a slot (an item's Open, a place's Details) is that control's, not a pick.
                const control = (event.target as Element).closest("a, button");
                if (control && control !== event.currentTarget && event.currentTarget.contains(control)) return;
                pick(o.value);
              }}
            >
              {slot !== undefined ? (
                <>
                  {multiple && rows ? (
                    <span className="uc-choice-tick uc-round" aria-hidden="true">
                      {selected ? <ChromeIcon name="check" size="sm" /> : null}
                    </span>
                  ) : null}
                  <span className="uc-choice-slot">{slot}</span>
                  {rows && details[index] !== undefined ? <RowDetail open={opened === o.value} hold={settled}>{details[index]}</RowDetail> : null}
                </>
              ) : rows ? (
                <>
                  {multiple ? (
                    <span className="uc-choice-tick uc-round" aria-hidden="true">
                      {selected ? <ChromeIcon name="check" size="sm" /> : null}
                    </span>
                  ) : null}
                  {o.image ? <Image {...childHost(props, `${o.value}-image`)} url={o.image} description={o.alt ?? ""} variant="smallFeature" /> : null}
                  <span className="uc-choice-main">
                    <span className="uc-choice-head">
                      {title}
                      {badge}
                    </span>
                    {o.meta ? <span className="uc-choice-meta">{o.meta}</span> : null}
                    {o.description ? <span className="uc-choice-desc">{o.description}</span> : null}
                    {details[index] !== undefined ? <RowDetail open={opened === o.value} hold={settled}>{details[index]}</RowDetail> : null}
                  </span>
                  {o.price ? <Price text={o.price} /> : null}
                </>
              ) : (
                <>
                  {o.image ? (
                    <div className="uc-choice-pic">
                      <Image {...childHost(props, `${o.value}-image`)} url={o.image} description={o.alt ?? ""} variant="largeFeature" />
                    </div>
                  ) : null}
                  {/* A picture card is the demo's stay: its name, the meta line under it, the price, the words, and
                      its badge on a line of its own at the foot. A card with no picture is its question: the meta as
                      the overline over the name, the badge in the corner. */}
                  {!pictured && (o.meta || badge) ? (
                    <span className="uc-choice-top">
                      {o.meta ? (
                        <span className="uc-text" data-variant="overline">
                          {o.meta}
                        </span>
                      ) : null}
                      {badge}
                    </span>
                  ) : null}
                  {title}
                  {pictured && o.meta ? <span className="uc-choice-meta">{o.meta}</span> : null}
                  {o.price ? <Price text={o.price} /> : null}
                  {o.description ? <span className="uc-choice-desc">{o.description}</span> : null}
                  {pictured && badge ? <span className="uc-choice-meta">{badge}</span> : null}
                </>
              )}
            </div>
          );
        })}
      </div>
      </PicturesOpen>
      {action && !oneTap ? (
        <div className="uc-foot">
          <span className="uc-foot-text">
            <span>{words}</span>
          </span>
          <span className="uc-foot-actions">
            <Button
              {...childHost(props, "action")}
              variant="primary"
              label={chooseLabel ?? "Continue"}
              iconEnd="arrow-right"
              busy={busy}
              readOnly={!valid || locked}
              action={action}
              onAction={() => props.onAction({ name: action.event.name, context: { ...(action.event.context ?? {}), value: multiple ? sel : sel[0] } })}
            />
          </span>
        </div>
      ) : null}
    </div>
  );
}
