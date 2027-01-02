import { Suspense, useCallback, useContext, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";

import { lazyWithRetry } from "@/lib/lazyWithRetry";
import { SecretAnswer } from "../chat/SecretAnswer";
import { vaultFieldTakesLongText } from "../host/canon";
import { SuccessTick } from "./Button";
import { FieldShell } from "./field";
import { useFieldIds } from "./field-ids";
import { AnsweredSecretsContext, SecretsRefusedContext, useFormField, VaultAgainContext } from "./form-context-b";
import { ChromeIcon } from "./icons";
import { useReduce } from "./motion";
import type { ComponentProps } from "./props-b";

/**
 * The long shape's control, loaded the first time a card draws one: most cards hold no such field. Through the app's
 * retry policy, as the lightbox's zoom is: after a deploy the old chunk is gone, and a plain lazy load would take the
 * card down with it.
 */
const VaultBlock = lazyWithRetry(() => import("./vault-block"));

export type VaultItemKind = "secret-text" | "secure-note" | "api-key" | "private-key" | "certificate" | "password" | "oauth-bundle" | "credential-bundle";

/** The canon's VaultPersist: the "Save permanently" offer. */
export type VaultPersist = {
  name: string;
  title?: string;
  description?: string;
  kind?: VaultItemKind;
  tags?: string[];
  aliases?: string[];
  /** The checkbox label; default "Save permanently". */
  label?: string;
  /** Whether the checkbox starts ticked. */
  default?: boolean;
};

export type VaultFieldProps = {
  label: string;
  /** The resolved `/__vault/<name>` binding: anything truthy means the vault already holds the capture (a reopened card). */
  value?: unknown;
  kind?: VaultItemKind;
  description?: string;
  required?: boolean;
  placeholder?: string;
  /** TextField's shape of the text: `longText` is a secret of several lines, taken by paste or from a file (vault-block.tsx); left out, the field's own kind decides (the canon's `vaultFieldTakesLongText`). */
  variant?: "shortText" | "longText";
  disablePasswordManager?: boolean;
  persist?: VaultPersist;
  /** The `<name>` of the field's `/__vault/<name>` binding, passed by the host (the resolved value carries no path). Without it nothing can be captured. */
  vaultName?: string;
};

/**
 * The chrome of a direct-to-vault secret: the vault badge with the reserved
 * lock icon, the brand stripe, a masked input and the line that says the
 * agent never sees the value. The value lives only in the input element
 * (uncontrolled, so React never writes it into the DOM's attributes), and is
 * handed to the host's `captureSecret` (contract.ts) exactly once, as
 * `{ name, value, persist? }` with `vaultName` as the name (the `<name>` of
 * the `/__vault/<name>` binding, never the component id): on the
 * enclosing FormFlow's submit, or, outside a form, when the field loses focus.
 * After the capture the input is gone and the field shows "Stored in the
 * vault"; a capture the host refuses brings the input back with a line that
 * says so. No network and no vault logic live here.
 *
 * In the long shape (`variant: "longText"`, or no variant and a key,
 * certificate or credential-file kind) the control is the block of
 * vault-block.tsx instead of the masked input, and the value waits in the
 * block's `SecretTextHold` (a private field no prop, state or developer panel
 * lists) until the form's submit takes it through the `take` the block binds;
 * the capture, the stored line and the read-back are the same.
 *
 * In a chat that takes no secret (`SecretsRefusedContext`, from the record's
 * `secretsRefused`: a hosted A2A chat or a jailed agent's) the field draws no
 * control at all and says secrets can't be entered there; an optional one
 * lets the form be sent without it.
 */
export default function VaultField(props: ComponentProps<VaultFieldProps>) {
  const { id, label, description, required, placeholder, disablePasswordManager, persist, vaultName, readOnly, density } = props;
  const reduce = useReduce();
  // A chat that takes no secret (a hosted A2A chat, a jailed agent's): the field draws no control and takes nothing.
  const closed = useContext(SecretsRefusedContext);
  const wired = typeof vaultName === "string" && vaultName.length > 0 && !closed;
  const input = useRef<HTMLInputElement>(null);
  const [hasValue, setHasValue] = useState(false);
  const [tick, setTick] = useState(Boolean(persist?.default));
  const [stored, setStored] = useState(false);
  const again = useContext(VaultAgainContext);
  // The card's round and revision at which the vault did not take the secret.
  const [refusedAt, setRefusedAt] = useState<string | null>(null);
  const refused = refusedAt === again.at;
  const captured = Boolean(props.value) || stored;
  // A secret that was entered here and did not get through is needed again, whatever the card says of the field
  // (unless this chat refuses secrets altogether and draws no input for an optional field).
  const needed = Boolean(required) || (!closed && (refused || (typeof vaultName === "string" && again.names.includes(vaultName))));
  // The long shape when the card asks for it, or when the field's kind is a key, a certificate or a credential file.
  const block = vaultFieldTakesLongText(props);
  // The long shape's way to its value, bound by the block while it is drawn.
  const blockTake = useRef<(() => string) | null>(null);
  const bindBlock = useCallback((take: (() => string) | null) => {
    blockTake.current = take;
  }, []);

  /** The value, out of its control: the masked input's own value, or the block's hold. */
  const take = (): string => {
    if (block) return blockTake.current?.() ?? "";
    const el = input.current;
    if (!el) return "";
    const value = el.value;
    el.value = "";
    return value;
  };

  const flush = () => {
    if (captured || !wired) return;
    const value = take();
    if (!value) return;
    setHasValue(false);
    setStored(true);
    setRefusedAt(null);
    const result = props.captureSecret?.({ name: vaultName, value, ...(persist && tick ? { persist } : {}) });
    if (result && typeof (result as Promise<unknown>).catch === "function") {
      (result as Promise<unknown>).catch(() => {
        setStored(false);
        setRefusedAt(again.at);
      });
    }
  };
  // Answered: a secret went if this page captured it, if the chat's row about the answer names it, or if the field is
  // required (the form cannot be sent without it). It reads as the answer bubble's own marker: the lock and "Saved to vault".
  const secrets = useContext(AnsweredSecretsContext); // secret-scan-ok: vault field names, never values
  const { inForm, locked: formLocked, answered, held, changed, ref: fieldRef } = useFormField(id, {
    flush,
    blocking: () => needed && !captured && !hasValue,
  });
  // The vault's own line says what the field is for, so the shell carries no help line and no checks: only "Required" when held.
  const ids = useFieldIds(undefined, [], held);
  const inputId = ids.control;
  const locked = readOnly || formLocked || !wired;
  const savedAs = persist && tick ? ` as ${persist.name}` : "";
  const answer = answered ? (captured || required || secrets?.includes(vaultName ?? "") ? <SecretAnswer /> : "") : undefined;

  return (
    <FieldShell view="VaultField" ids={ids} label={label} required={needed} failing={null} held={held} answer={answer} density={density} as="label" fieldRef={fieldRef}>
      <div className="uc-vault">
        <div className="uc-vault-head">
          <span className="uc-vault-badge">
            <ChromeIcon name="lock" size="sm" />
            Arc's Vault
          </span>
          <span id={`${id}-desc`}>
            {closed ? "Secrets can't be entered in this chat." : !wired ? "Not connected to the vault yet." : (description ?? "Goes straight to the vault. The agent never sees it.")}
          </span>
        </div>
        <AnimatePresence mode="wait" initial={false}>
          {captured ? (
            // While the field's own region says it (below), the words are drawn for the eye only.
            <motion.div key="stored" className="uc-vault-saved" aria-hidden={stored ? "true" : undefined} initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
              <SuccessTick reduce={reduce} />
              Stored in the vault{savedAs}
            </motion.div>
          ) : closed ? null : (
            <motion.div key="input" exit={{ opacity: 0 }}>
              {block ? (
                // Its own boundary, so the block loading holds its place and never hides the card around it.
                <Suspense fallback={<div className="uc-vault-block" data-loading="" aria-busy="true" />}>
                  <VaultBlock
                    inputId={inputId}
                    labelId={ids.label}
                    bind={bindBlock}
                    disabled={locked}
                    placeholder={placeholder}
                    describedBy={held ? `${id}-desc ${ids.checks}` : `${id}-desc`}
                    required={needed}
                    invalid={held}
                    onHeld={(next) => {
                      setHasValue(next);
                      changed();
                    }}
                  />
                </Suspense>
              ) : (
                <input
                  id={inputId}
                  ref={input}
                  className="uc-input"
                  type="password"
                  autoComplete={disablePasswordManager ? "off" : "new-password"}
                  autoCapitalize="off"
                  spellCheck={false}
                  data-1p-ignore={disablePasswordManager ? "true" : undefined}
                  data-lpignore={disablePasswordManager ? "true" : undefined}
                  data-bwignore={disablePasswordManager ? "true" : undefined}
                  placeholder={placeholder ?? "••••••••••••"}
                  disabled={locked}
                  aria-describedby={held ? `${id}-desc ${ids.checks}` : `${id}-desc`}
                  aria-required={needed ? "true" : undefined}
                  aria-invalid={held ? "true" : undefined}
                  onInput={(e) => {
                    setHasValue(Boolean((e.target as HTMLInputElement).value));
                    changed();
                  }}
                  onBlur={() => {
                    if (!inForm && hasValue) flush();
                  }}
                />
              )}
            </motion.div>
          )}
        </AnimatePresence>
        {/* A capture is said through a region that is there, empty, before it: one drawn with its words is not heard. A
            field drawn with its secret already stored (a reopened card) says nothing new. */}
        <span role="status" className="uc-sr">
          {stored ? `Stored in the vault${savedAs}` : ""}
        </span>
        {refused && !captured ? (
          <span className="uc-field-check" role="alert">
            <ChromeIcon name="circle-alert" size="sm" />
            <span>The vault did not take it. Enter it again.</span>
          </span>
        ) : null}
        {persist && !captured && !closed ? (
          <label className="uc-vault-persist">
            <input type="checkbox" checked={tick} disabled={locked} onChange={(e) => setTick(e.target.checked)} />
            <span>
              {persist.label ?? "Save permanently"} as <code>{persist.name}</code>
            </span>
          </label>
        ) : null}
      </div>
    </FieldShell>
  );
}
