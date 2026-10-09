import { useRef, useState } from "react";

import { Input } from "@/components/ui/input";

import { FieldShell } from "./field";
import { useFieldIds } from "./field-ids";
import { useFormField } from "./form-context-b";
import { ChromeIcon } from "./icons";
import type { ComponentProps } from "./props-b";
import { failingChecks, type CheckResult } from "./types";

export type KeyValueFieldProps = {
  label: string;
  description?: string;
  required?: boolean;
  /** The value inputs' placeholder. */
  placeholder?: string;
  value?: Record<string, string>;
  onChange?: (value: Record<string, string>) => void;
  /** Keys the agent wants filled; they are shown as fixed rows. */
  keys?: string[];
  /** Whether the user may add rows of their own (default true). */
  allowCustomKeys?: boolean;
  checks?: CheckResult[];
};

type Row = { rid: number; key: string; value: string; fixed: boolean };

function seedRows(keys: string[] | undefined, value: Record<string, string> | undefined, nextId: () => number): Row[] {
  const rows: Row[] = [];
  const seen = new Set<string>();
  for (const k of Array.isArray(keys) ? keys : []) {
    if (typeof k !== "string" || seen.has(k)) continue;
    seen.add(k);
    rows.push({ rid: nextId(), key: k, value: value?.[k] ?? "", fixed: true });
  }
  for (const [k, v] of Object.entries(value ?? {})) {
    if (seen.has(k)) continue;
    seen.add(k);
    rows.push({ rid: nextId(), key: k, value: typeof v === "string" ? v : String(v ?? ""), fixed: false });
  }
  return rows;
}

function toRecord(rows: Row[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of rows) {
    const k = r.key.trim();
    if (!k) continue;
    out[k] = r.value;
  }
  return out;
}

/**
 * Pairs of key and value: the agent's keys as fixed rows plus, when allowed,
 * rows the user adds. Emits a plain record; rows with an empty key are not
 * part of it.
 */
export default function KeyValueField(props: ComponentProps<KeyValueFieldProps>) {
  const { id, label, description, required, placeholder = "Value", keys, allowCustomKeys = true, checks, readOnly, density } = props;
  const failing = failingChecks(checks);
  const counter = useRef(0);
  const nextId = () => ++counter.current;
  const [rows, setRows] = useState<Row[]>(() => seedRows(keys, props.value, nextId));
  const [seeded, setSeeded] = useState(props.value);
  if (seeded !== props.value) {
    // A new value from the host re-seeds the rows in the same commit.
    setSeeded(props.value);
    const next = seedRows(keys, props.value, nextId);
    if (JSON.stringify(toRecord(next)) !== JSON.stringify(toRecord(rows))) setRows(next);
  }
  const record = toRecord(rows);
  const { locked: formLocked, answered, held, changed, ref: fieldRef } = useFormField(id, {
    getValue: () => record,
    blocking: () => (required && !Object.values(record).some((v) => v.trim())) || failing.length > 0,
  });
  const ids = useFieldIds(description, failing, held);
  const locked = readOnly || formLocked;
  // Answered: the pairs given, a line each.
  const answer = answered ? Object.entries(record).filter(([, v]) => v.trim()).map(([k, v]) => `${k}: ${v}`).join("\n") : undefined;

  const update = (next: Row[]) => {
    setRows(next);
    props.onChange?.(toRecord(next));
    changed();
  };
  const setKey = (rid: number, key: string) => update(rows.map((r) => (r.rid === rid ? { ...r, key } : r)));
  const setValue = (rid: number, value: string) => update(rows.map((r) => (r.rid === rid ? { ...r, value } : r)));
  const remove = (rid: number) => update(rows.filter((r) => r.rid !== rid));
  const add = () => update([...rows, { rid: nextId(), key: "", value: "", fixed: false }]);

  return (
    <FieldShell view="KeyValueField" ids={ids} label={label} description={description} required={required} failing={failing} held={held} answer={answer} density={density} as="group" fieldRef={fieldRef}>
      <div className="uc-kv-rows" role="group" aria-labelledby={ids.label} aria-describedby={ids.describedBy} aria-invalid={failing.length > 0 || held ? true : undefined}>
        {rows.map((r) => (
          <div key={r.rid} className="uc-kv-row" data-fixed={r.fixed || locked || !allowCustomKeys ? "true" : undefined}>
            {r.fixed ? (
              <span className="uc-kv-key">{r.key}</span>
            ) : (
              <Input className="uc-input" data-size="sm" value={r.key} placeholder="Key" aria-label={`${label}: key`} disabled={locked} onChange={(e) => setKey(r.rid, e.target.value)} />
            )}
            <Input className="uc-input" data-size="sm" value={r.value} placeholder={placeholder} aria-label={r.fixed ? r.key : `${label}: value`} disabled={locked} onChange={(e) => setValue(r.rid, e.target.value)} />
            {!r.fixed && !locked && allowCustomKeys ? (
              <button type="button" className="uc-kv-remove" aria-label={`Remove ${r.key || "row"}`} onClick={() => remove(r.rid)}>
                <ChromeIcon name="x" size="sm" />
              </button>
            ) : null}
          </div>
        ))}
      </div>
      {!locked && allowCustomKeys ? (
        <div className="uc-chips">
          <button type="button" className="uc-chip" data-variant="ghost" onClick={add}>
            <ChromeIcon name="plus" size="sm" />
            <span>Add row</span>
          </button>
        </div>
      ) : null}
    </FieldShell>
  );
}
