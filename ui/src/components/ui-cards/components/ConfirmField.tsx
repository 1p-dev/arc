import { useState } from "react";

import { useFormField } from "./form-context-b";
import type { ComponentProps, ResolvedCheck } from "./props-b";
import { failingChecks, FieldChecks, FieldHead, Icon, useRovingGroup } from "./shared-b";

export type ConfirmFieldProps = {
  label: string;
  description?: string;
  required?: boolean;
  value?: boolean | null;
  onChange?: (value: boolean) => void;
  confirmLabel?: string;
  denyLabel?: string;
  checks?: ResolvedCheck[];
};

/**
 * A yes-or-no question as two chips in one radio group: one tab stop, arrows
 * move, Enter or Space picks. The value is a boolean; the labels are the
 * agent's words ("Yes" and "No" by default). A single-click field: an
 * enclosing FormFlow with `autoSubmit` submits on the pick.
 */
export default function ConfirmField(props: ComponentProps<ConfirmFieldProps>) {
  const { id, label, description, required, confirmLabel = "Yes", denyLabel = "No", checks, readOnly } = props;
  const controlled = props.value !== undefined;
  const [inner, setInner] = useState<boolean | null>(null);
  const value = controlled ? (props.value ?? null) : inner;
  const { locked: formLocked, changed } = useFormField(id, {
    getValue: () => value,
    blocking: () => (required && value == null) || failingChecks(checks),
    instant: true,
  });
  const locked = readOnly || formLocked;
  const pick = (key: string) => {
    if (locked) return;
    const next = key === "yes";
    if (!controlled) setInner(next);
    props.onChange?.(next);
    changed();
  };
  const selected = value === true ? "yes" : value === false ? "no" : null;
  const bind = useRovingGroup(["yes", "no"], selected, locked, pick);
  const chip = (key: "yes" | "no", text: string) => {
    const b = bind(key);
    const checked = selected === key;
    return (
      <button type="button" role="radio" aria-checked={checked ? "true" : "false"} aria-disabled={locked ? "true" : "false"} className="uicb-chip uicb-sel" tabIndex={b.tabIndex} ref={b.ref} onKeyDown={b.onKeyDown} onFocus={b.onFocus} onClick={() => pick(key)}>
        {checked ? <Icon name="check" size="sm" /> : null}
        <span>{text}</span>
      </button>
    );
  };
  return (
    <div className="uicb-field">
      <FieldHead id={id} label={label} description={description} required={required} />
      <div className="uicb-chips" role="radiogroup" aria-labelledby={`${id}-label`} aria-describedby={description ? `${id}-desc` : undefined} aria-required={required ? "true" : undefined}>
        {chip("yes", confirmLabel)}
        {chip("no", denyLabel)}
      </div>
      <FieldChecks checks={checks} />
    </div>
  );
}
