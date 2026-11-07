/**
 * The chrome every input shares, the one field design of the catalogue: the
 * label (the question it asks; a required field draws no mark, as the demo,
 * its control carrying `aria-required`), the control, the help line under it,
 * and the failing checks, each in the danger tone with the circle alert. The
 * checks sit in a live region that is always there, so a check that starts
 * failing is announced. When the form held a submit or a step on the field
 * (`held`) and no check of its own says why, the same block says "Required"
 * until the field is filled: the form's own way of saying it. Once its form is
 * answered, a field reads its answer back instead (`answer`): its short label
 * in the muted tone over the answer as plain text, as the demo reads an
 * answered form back (its review's facts), with no control, help line or
 * checks; an empty answer says "Not given". The short label is the answer
 * row's own (chat/readBack.ts), so the card and the receipt in the chat name a
 * field alike, and never by the help an agent wrote into its label. A single
 * control uses a real `<label for>`; a group (chips, radios, a segmented track,
 * a key-value list) names itself through `aria-labelledby`, so the label is a
 * span. A text field may draw its label inside its box, before the text in the
 * muted tone (a mail client's To), or for screen readers alone (a message's
 * body); either way it stays the control's name, and an answered field reads
 * its label back as any other.
 */
import { useContext, type ReactNode } from "react";
import { CircleAlert } from "lucide-react";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import { shortFieldLabel } from "../chat/readBack";
import { CollapsedFieldsContext, type FieldLink } from "./collapsed-fields";
import type { FieldIds } from "./field-ids";
import type { CheckResult, Density } from "./types";
import { InlineMarkdown } from "./Text";

interface FieldShellProps {
  /** The catalogue name, stamped as `data-view` on the root as every component does. */
  view: string;
  ids: FieldIds;
  label: string | undefined;
  description?: string;
  required?: boolean;
  /** The failing checks; `null` for a field the catalogue gives no checks, which then has a checks region only when required. */
  failing: CheckResult[] | null;
  /** The form held a submit or a step on this field and it still holds (useFormField's `held`). */
  held?: boolean;
  /** Once the field's form is answered (useFormField's `answered`), the answer to read back in place of the control. */
  answer?: ReactNode;
  density: Density;
  /** `label` renders a `<label for>` for one control; `group` renders a span the group points at. */
  as: "label" | "group";
  /** A value shown at the end of the label line (the slider's number). */
  value?: ReactNode;
  /** Where the label is drawn (TextField's `labelStyle`): over the control, inside its box before it, or for screen readers alone. */
  labelStyle?: "above" | "inline" | "hidden";
  /** What sits under the control, before the help line: the links that open the fields behind it (components/collapsed-fields.ts). */
  after?: ReactNode;
  className?: string;
  /** The form's handle on the field (useFormField's `ref`): where a held-back submit sends focus. */
  fieldRef?: (element: HTMLElement | null) => void;
  children: ReactNode;
}

/** The line under a field the form held for being empty: the danger tone and the circle alert, as a failing check. */
export function RequiredLine() {
  return (
    <p className="uc-field-check" data-required-line="">
      <CircleAlert className="uc-icon" data-size="sm" aria-hidden="true" />
      Required
    </p>
  );
}

/** The links under a field, at its end: each names its field ("Cc"), and its press opens it ("Add Cc"). */
export function FieldLinks({ links }: { links: readonly FieldLink[] }) {
  const fields = useContext(CollapsedFieldsContext);
  return (
    <div className="uc-field-links">
      {links.map((link) => (
        <button
          key={link.id}
          type="button"
          className="uc-field-link"
          data-field-link={link.id}
          aria-label={`Add ${link.label}`}
          onClick={() => fields?.reveal(link.id, true)}
        >
          {link.label}
        </button>
      ))}
    </div>
  );
}

/**
 * A field of an answered form: its short label over its answer, read back as plain text; an empty answer says so. The
 * two stack, so the answer has the field's whole width (operator, 2026-10-20: beside a column as wide as the whole
 * label, a UUID broke after every hyphen).
 */
export function AnsweredField({
  view,
  label,
  answer,
  fieldRef,
}: {
  view: string;
  label?: string;
  answer: ReactNode;
  fieldRef?: (element: HTMLElement | null) => void;
}) {
  return (
    <div ref={fieldRef} className="uc-field" data-view={view} data-answered="">
      <span className="uc-field-label">{label ? shortFieldLabel(label) : null}</span>
      <span className="uc-field-answer">
        {answer === "" || answer == null ? (
          <span className="uc-field-none">Not given</span>
        ) : (
          answer
        )}
      </span>
    </div>
  );
}

export function FieldShell({
  view,
  ids,
  label,
  description,
  required,
  failing,
  held,
  answer,
  density,
  as,
  value,
  labelStyle,
  after,
  className,
  fieldRef,
  children,
}: FieldShellProps) {
  if (answer !== undefined)
    return <AnsweredField view={view} label={label} answer={answer} fieldRef={fieldRef} />;
  const labelText = typeof label === "string" && label.length > 0 ? label : undefined;
  const placed = labelText ? (labelStyle ?? "above") : "above";
  const labelClass = cn("uc-field-label", placed === "hidden" && "sr-only");
  const labelNode = labelText ? (
    as === "label" ? (
      <Label htmlFor={ids.control} id={ids.label} className={labelClass}>
        {labelText}
      </Label>
    ) : (
      <span id={ids.label} className={labelClass}>
        {labelText}
      </span>
    )
  ) : (
    <span />
  );
  return (
    <div
      ref={fieldRef}
      className={cn("uc-field", className)}
      data-view={view}
      data-density={density}
      data-label-style={placed === "above" ? undefined : placed}
    >
      {placed === "hidden" ? (
        labelNode
      ) : placed === "above" && (labelText || value !== undefined) ? (
        <div className="uc-field-head">
          {labelNode}
          {value !== undefined ? <span className="uc-field-value uc-tnum">{value}</span> : null}
        </div>
      ) : null}
      {placed === "inline" ? (
        <div className="uc-field-inline">
          {labelNode}
          {children}
        </div>
      ) : (
        children
      )}
      {after}
      {description && ids.description ? (
        <p className="uc-field-desc" id={ids.description}>
          <InlineMarkdown source={description} />
        </p>
      ) : null}
      {failing || required ? (
        <div id={ids.checks} role="status" className="uc-field-checks">
          {failing?.map((check, index) => (
            <p className="uc-field-check" key={`${index}:${check.message}`}>
              <CircleAlert className="uc-icon" data-size="sm" aria-hidden="true" />
              {check.message}
            </p>
          ))}
          {held && !failing?.length ? <RequiredLine /> : null}
        </div>
      ) : null}
    </div>
  );
}
