import { useId, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";

import { useFormField } from "./form-context-b";
import type { ComponentProps } from "./props-b";
import { Icon, SuccessTick } from "./shared-b";

export type VaultFieldProps = {
  label: string;
  /** The vault field name `captureSecret` receives; the component id when absent. */
  name?: string;
  help?: string;
  /** When set, the user may tick "Save permanently as <persistName>"; the choice travels as the capture's third argument. */
  persistName?: string;
  placeholder?: string;
  /** The host says the secret is already in the vault (a reopened card). */
  captured?: boolean;
  /** Where the secret goes, straight from the browser: the host's capture, never the data model. */
  captureSecret?: (fieldId: string, value: string, options?: { persistAs?: string }) => void;
};

/**
 * The chrome of a direct-to-vault secret: the vault badge with the reserved
 * lock icon, the brand stripe, a masked input and the line that says the
 * agent never sees the value. The value lives only in the input element
 * (uncontrolled, so React never writes it into the DOM's attributes), and is
 * handed to `captureSecret` exactly once: on the enclosing FormFlow's submit,
 * or, outside a form, when the field loses focus. After the capture the input
 * is gone and the field shows "Stored in the vault". No network and no vault
 * logic live here.
 */
export default function VaultField(props: ComponentProps<VaultFieldProps>) {
  const { id, label, help, persistName, placeholder, readOnly } = props;
  const name = props.name ?? id;
  const inputId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [hasValue, setHasValue] = useState(false);
  const [persist, setPersist] = useState(true);
  const [stored, setStored] = useState(false);
  const captured = Boolean(props.captured) || stored;

  const flush = () => {
    const el = input.current;
    if (!el || captured) return;
    const value = el.value;
    if (!value) return;
    el.value = "";
    setHasValue(false);
    setStored(true);
    props.captureSecret?.(name, value, persistName ? { persistAs: persist ? persistName : undefined } : undefined);
  };
  const { inForm, locked: formLocked } = useFormField(id, { flush });
  const locked = readOnly || formLocked;

  return (
    <div className="uicb-field">
      <label className="uicb-label" htmlFor={inputId}>
        {label}
      </label>
      <div className="uicb-vault">
        <div className="uicb-vault-head">
          <span className="uicb-vault-badge">
            <Icon name="lock" size="sm" />
            Easy Vault
          </span>
          <span>{help ?? "Goes straight to the vault. The agent never sees it."}</span>
        </div>
        <AnimatePresence mode="wait" initial={false}>
          {captured ? (
            <motion.div key="stored" className="uicb-vault-saved" role="status" initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
              <SuccessTick />
              Stored in the vault{persist && persistName ? ` as ${persistName}` : ""}
            </motion.div>
          ) : (
            <motion.div key="input" exit={{ opacity: 0 }}>
              <input
                id={inputId}
                ref={input}
                className="uicb-input"
                type="password"
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                placeholder={placeholder ?? "••••••••••••"}
                disabled={locked}
                onInput={(e) => setHasValue(Boolean((e.target as HTMLInputElement).value))}
                onBlur={() => {
                  if (!inForm && hasValue) flush();
                }}
              />
            </motion.div>
          )}
        </AnimatePresence>
        {persistName && !captured ? (
          <label className="uicb-check-row">
            <input type="checkbox" checked={persist} disabled={locked} onChange={(e) => setPersist(e.target.checked)} />
            <span>
              Save permanently as <code>{persistName}</code>
            </span>
          </label>
        ) : null}
      </div>
    </div>
  );
}
