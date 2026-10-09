/**
 * The ids a field's chrome shares between the control, its label, its helper
 * text and its failing checks, so `aria-describedby` and `aria-labelledby`
 * always point at something that exists.
 */
import { useId } from "react";
import type { CheckResult } from "./types";

export interface FieldIds {
  /** The id for the control, or the group. */
  control: string;
  /** The id of the label element. */
  label: string;
  /** The id of the description paragraph, when there is one. */
  description: string | undefined;
  /** The id of the failing-checks block, when there is one. */
  checks: string | undefined;
  /** What to put in `aria-describedby`, or undefined when there is nothing to describe. */
  describedBy: string | undefined;
}

/** `held`: the form stopped on this field (useFormField), so its checks block carries the "Required" line. */
export function useFieldIds(description: string | undefined, failing: CheckResult[], held = false): FieldIds {
  const base = useId();
  const descriptionId = description ? `${base}-desc` : undefined;
  const checksId = failing.length > 0 || held ? `${base}-checks` : undefined;
  const parts = [descriptionId, checksId].filter((part): part is string => Boolean(part));
  return {
    control: `${base}-control`,
    label: `${base}-label`,
    description: descriptionId,
    checks: checksId,
    describedBy: parts.length ? parts.join(" ") : undefined,
  };
}
