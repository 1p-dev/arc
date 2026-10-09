/**
 * DateTimeInput: a date, a time or both, through the browser's native picker
 * on the shadcn Input. The value is ISO 8601 as the card stores it; the input
 * works in the user's local time with no zone, so what it emits is the local
 * wall-clock string (`YYYY-MM-DD`, `HH:mm` or `YYYY-MM-DDTHH:mm`) and the host
 * or the agent attaches a zone if it needs one.
 */
import { Input } from "@/components/ui/input";
import { FieldShell } from "./field";
import { useFieldIds } from "./field-ids";
import { useFormField } from "./form-context-b";
import { readableDateTime, toInputValue, type DateTimeKind } from "./iso";
import { failingChecks, weightStyle, type ComponentProps, type FieldProps } from "./types";

export interface DateTimeInputProps extends FieldProps {
  value: string;
  enableDate?: boolean;
  enableTime?: boolean;
  min?: string;
  max?: string;
  onChange?: (value: string) => void;
}

export default function DateTimeInput({
  id,
  label,
  description,
  required,
  value,
  enableDate,
  enableTime,
  min,
  max,
  checks,
  onChange,
  accessibility,
  weight,
  readOnly,
  density,
}: ComponentProps<DateTimeInputProps>) {
  const failing = failingChecks(checks);
  const kind: DateTimeKind = enableDate && enableTime ? "datetime-local" : enableTime && !enableDate ? "time" : "date";
  const text = typeof value === "string" ? value : "";
  const form = useFormField(id, {
    getValue: () => text,
    blocking: () => (required === true && text.trim() === "") || failing.length > 0,
  });
  const ids = useFieldIds(description, failing, form.held);
  const locked = readOnly || form.locked;
  return (
    <FieldShell view="DateTimeInput" ids={ids} label={label} description={description} required={required} failing={failing} held={form.held} answer={form.answered ? readableDateTime(toInputValue(value, kind), kind) : undefined} density={density} as="label" fieldRef={form.ref}>
      <div style={weightStyle(weight)}>
        <Input
          id={ids.control}
          className="uc-input"
          type={kind}
          value={toInputValue(value, kind)}
          min={toInputValue(min, kind) || undefined}
          max={toInputValue(max, kind) || undefined}
          disabled={locked}
          onChange={(event) => {
            onChange?.(event.target.value);
            form.changed();
          }}
          aria-required={required ? true : undefined}
          aria-invalid={failing.length > 0 || form.held ? true : undefined}
          aria-describedby={ids.describedBy}
          aria-label={accessibility?.label ?? (label ? undefined : kind === "time" ? "Time" : "Date")}
        />
      </div>
    </FieldShell>
  );
}
