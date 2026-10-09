/**
 * TextField: one line, several lines or a number, with the question as its
 * label and the helper text under it. Built on the shadcn Input and Textarea,
 * restyled to the inset hairline; `readOnly` disables it.
 */
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { FieldShell } from "./field";
import { useFieldIds } from "./field-ids";
import { useFormField } from "./form-context-b";
import { failingChecks, weightStyle, type ComponentProps, type FieldProps } from "./types";

export interface TextFieldProps extends FieldProps {
  label: string;
  placeholder?: string;
  value?: string;
  variant?: "shortText" | "longText" | "number";
  onChange?: (value: string) => void;
}

export default function TextField({
  id,
  label,
  description,
  required,
  placeholder,
  value,
  variant,
  checks,
  onChange,
  accessibility,
  weight,
  readOnly,
  density,
}: ComponentProps<TextFieldProps>) {
  const failing = failingChecks(checks);
  const text = typeof value === "string" ? value : value == null ? "" : String(value);
  const form = useFormField(id, {
    getValue: () => text,
    blocking: () => (required === true && text.trim() === "") || failing.length > 0,
  });
  const ids = useFieldIds(description, failing, form.held);
  const locked = readOnly || form.locked;
  const change = (next: string) => {
    onChange?.(next);
    form.changed();
  };
  const shared = {
    id: ids.control,
    className: "uc-input",
    value: text,
    placeholder: typeof placeholder === "string" ? placeholder : undefined,
    disabled: locked,
    "aria-required": required ? true : undefined,
    "aria-invalid": failing.length > 0 || form.held ? true : undefined,
    "aria-describedby": ids.describedBy,
    "aria-label": accessibility?.label,
  };
  return (
    <FieldShell view="TextField" ids={ids} label={label} description={description} required={required} failing={failing} held={form.held} answer={form.answered ? text : undefined} density={density} as="label" className={undefined} fieldRef={form.ref}>
      <div style={weightStyle(weight)}>
        {variant === "longText" ? (
          <Textarea {...shared} rows={3} onChange={(event) => change(event.target.value)} />
        ) : (
          <Input
            {...shared}
            type={variant === "number" ? "number" : "text"}
            inputMode={variant === "number" ? "decimal" : undefined}
            onChange={(event) => change(event.target.value)}
          />
        )}
      </div>
    </FieldShell>
  );
}
