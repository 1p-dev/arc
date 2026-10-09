import { useState } from "react";

import { FieldShell } from "./field";
import { useFieldIds } from "./field-ids";
import { useFormField } from "./form-context-b";
import { ChromeIcon } from "./icons";
import type { ComponentProps } from "./props-b";
import { useRovingGroup } from "./roving";
import { failingChecks, type CheckResult } from "./types";

export type ConfirmFieldProps = {
  label: string;
  description?: string;
  required?: boolean;
  value?: boolean | null;
  onChange?: (value: boolean) => void;
  confirmLabel?: string;
  denyLabel?: string;
  checks?: CheckResult[];
};

/**
 * A yes-or-no question as two chips in one radio group: one tab stop, arrows
 * move, Enter or Space picks (the chips are native buttons, so the browser
 * turns those keys into the click). The value is a boolean; the labels are
 * the agent's words ("Yes" and "No" by default). A single-click field: an
 * enclosing FormFlow with `autoSubmit` submits on the pick.
 */
export default function ConfirmField(props: ComponentProps<ConfirmFieldProps>) {
  const { id, label, description, required, confirmLabel = "Yes", denyLabel = "No", checks, readOnly, density } = props;
  const failing = failingChecks(checks);
  const controlled = props.value !== undefined;
  const [inner, setInner] = useState<boolean | null>(null);
  const value = controlled ? (props.value ?? null) : inner;
  const { locked: formLocked, answered, held, changed, ref: fieldRef } = useFormField(id, {
    getValue: () => value,
    blocking: () => (required && value == null) || failing.length > 0,
    instant: true,
  });
  const ids = useFieldIds(description, failing, held);
  const locked = readOnly || formLocked;
  const pick = (key: string) => {
    if (locked) return;
    const next = key === "yes";
    if (!controlled) setInner(next);
    props.onChange?.(next);
    changed();
  };
  const selected = value === true ? "yes" : value === false ? "no" : null;
  const bind = useRovingGroup(["yes", "no"], selected, locked, pick, { nativeActivation: true });
  const chip = (key: "yes" | "no", text: string) => {
    const b = bind(key);
    const checked = selected === key;
    return (
      <button type="button" role="radio" aria-checked={checked ? "true" : "false"} aria-disabled={locked ? "true" : "false"} className="uc-chip" tabIndex={b.tabIndex} ref={b.ref} onKeyDown={b.onKeyDown} onFocus={b.onFocus} onClick={() => pick(key)}>
        {checked ? <ChromeIcon name="check" size="sm" /> : null}
        <span>{text}</span>
      </button>
    );
  };
  return (
    <FieldShell view="ConfirmField" ids={ids} label={label} description={description} required={required} failing={failing} held={held} answer={answered ? (value === true ? confirmLabel : value === false ? denyLabel : "") : undefined} density={density} as="group" fieldRef={fieldRef}>
      <div className="uc-chips" role="radiogroup" aria-labelledby={ids.label} aria-describedby={ids.describedBy} aria-required={required ? "true" : undefined} aria-invalid={failing.length > 0 || held ? "true" : undefined}>
        {chip("yes", confirmLabel)}
        {chip("no", denyLabel)}
      </div>
    </FieldShell>
  );
}
