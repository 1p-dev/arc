import { useId, useState } from "react";

import { useFormField } from "./form-context-b";
import type { ComponentProps } from "./props-b";
import { Icon, useRovingGroup } from "./shared-b";

export type ConfirmFieldProps = {
  label: string;
  help?: string;
  value?: boolean | null;
  onChange?: (value: boolean) => void;
  confirmLabel?: string;
  denyLabel?: string;
};

/**
 * A yes-or-no question as two chips in one radio group: one tab stop, arrows
 * move, Enter or Space picks. The value is a boolean; the labels are the
 * agent's words ("Yes" and "No" by default).
 */
export default function ConfirmField(props: ComponentProps<ConfirmFieldProps>) {
  const { id, label, help, confirmLabel = "Yes", denyLabel = "No", readOnly } = props;
  const labelId = useId();
  const helpId = useId();
  const controlled = props.value !== undefined;
  const [inner, setInner] = useState<boolean | null>(null);
  const value = controlled ? (props.value ?? null) : inner;
  const { locked: formLocked } = useFormField(id, { getValue: () => value });
  const locked = readOnly || formLocked;
  const pick = (key: string) => {
    if (locked) return;
    const next = key === "yes";
    if (!controlled) setInner(next);
    props.onChange?.(next);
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
      <span className="uicb-label" id={labelId}>
        {label}
      </span>
      <div className="uicb-chips" role="radiogroup" aria-labelledby={labelId} aria-describedby={help ? helpId : undefined}>
        {chip("yes", confirmLabel)}
        {chip("no", denyLabel)}
      </div>
      {help ? (
        <span className="uicb-help" id={helpId}>
          {help}
        </span>
      ) : null}
    </div>
  );
}
