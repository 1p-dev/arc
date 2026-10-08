/**
 * The chrome every input shares: the label (the question it asks), the
 * helper text under it, the required mark, and the failing checks. A single
 * control uses a real `<label for>`; a group (chips, radios, a segmented
 * track) names itself through `aria-labelledby`, so the label is a span.
 */
import type { ReactNode } from "react";
import { CircleAlert } from "lucide-react";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import type { FieldIds } from "./field-ids";
import type { CheckResult, Density } from "./types";

interface FieldShellProps {
  /** The catalogue name, stamped as `data-view` on the root as every component does. */
  view: string;
  ids: FieldIds;
  label: string | undefined;
  description?: string;
  required?: boolean;
  failing: CheckResult[];
  density: Density;
  /** `label` renders a `<label for>` for one control; `group` renders a span the group points at. */
  as: "label" | "group";
  /** A value shown at the end of the label line (the slider's number). */
  value?: ReactNode;
  className?: string;
  children: ReactNode;
}

export function FieldShell({ view, ids, label, description, required, failing, density, as, value, className, children }: FieldShellProps) {
  const labelText = typeof label === "string" && label.length > 0 ? label : undefined;
  const mark = required ? (
    <span className="uc-field-req" aria-hidden="true">
      *
    </span>
  ) : null;
  return (
    <div className={cn("uc-field", className)} data-view={view} data-density={density}>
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
          {description}
        </p>
      ) : null}
      {failing.length > 0 && ids.checks ? (
        <div id={ids.checks} role="status">
          {failing.map((check, index) => (
            <p className="uc-field-check" key={index}>
              <CircleAlert className="uc-icon" data-size="sm" aria-hidden="true" />
              {check.message}
            </p>
          ))}
        </div>
      ) : null}
    </div>
  );
}
