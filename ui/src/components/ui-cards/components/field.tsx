/**
 * The chrome every input shares, the one field design of the catalogue: the
 * label (the question it asks) with a brand asterisk when it must be filled,
 * the control, the help line under it, and the failing checks, each in the
 * danger tone with the circle alert. The checks sit in a live region that is
 * always there, so a check that starts failing is announced. A single control
 * uses a real `<label for>`; a group (chips, radios, a segmented track, a
 * key-value list) names itself through `aria-labelledby`, so the label is a
 * span.
 */
import type { ReactNode } from "react";
import { CircleAlert } from "lucide-react";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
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
  /** The failing checks; `null` for a field the catalogue gives no checks, which then has no checks region. */
  failing: CheckResult[] | null;
  density: Density;
  /** `label` renders a `<label for>` for one control; `group` renders a span the group points at. */
  as: "label" | "group";
  /** A value shown at the end of the label line (the slider's number). */
  value?: ReactNode;
  className?: string;
  /** The form's handle on the field (useFormField's `ref`): where a held-back submit sends focus. */
  fieldRef?: (element: HTMLElement | null) => void;
  children: ReactNode;
}

export function FieldShell({ view, ids, label, description, required, failing, density, as, value, className, fieldRef, children }: FieldShellProps) {
  const labelText = typeof label === "string" && label.length > 0 ? label : undefined;
  const mark = required ? (
    <span className="uc-field-req" aria-hidden="true">
      *
    </span>
  ) : null;
  return (
    <div ref={fieldRef} className={cn("uc-field", className)} data-view={view} data-density={density}>
      {labelText || value !== undefined ? (
        <div className="uc-field-head">
          {labelText ? (
            as === "label" ? (
              <Label htmlFor={ids.control} id={ids.label} className="uc-field-label">
                {labelText}
                {mark}
              </Label>
            ) : (
              <span id={ids.label} className="uc-field-label">
                {labelText}
                {mark}
              </span>
            )
          ) : (
            <span />
          )}
          {value !== undefined ? <span className="uc-field-value uc-tnum">{value}</span> : null}
        </div>
      ) : null}
      {children}
      {description && ids.description ? (
        <p className="uc-field-desc" id={ids.description}>
          <InlineMarkdown source={description} />
        </p>
      ) : null}
      {failing ? (
        <div id={ids.checks} role="status" className="uc-field-checks">
          {failing.map((check, index) => (
            <p className="uc-field-check" key={`${index}:${check.message}`}>
              <CircleAlert className="uc-icon" data-size="sm" aria-hidden="true" />
              {check.message}
            </p>
          ))}
        </div>
      ) : null}
    </div>
  );
}
