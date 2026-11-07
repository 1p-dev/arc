/**
 * TextField: one line, several lines or a number, with the question as its
 * label and the helper text under it. Built on the shadcn Input and Textarea,
 * restyled to the inset hairline; `readOnly` disables it. Its label may sit
 * inside its box or be for screen readers alone (`labelStyle`, components/field.tsx),
 * and it may start closed behind a link under the field before it
 * (`collapsed`, components/collapsed-fields.ts), as an email's Cc under its To.
 */
import { X } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useCollapsedField } from "./collapsed-fields";
import { FieldLinks, FieldShell } from "./field";
import { useFieldIds } from "./field-ids";
import { useFormField } from "./form-context-b";
import { failingChecks, weightStyle, type ComponentProps, type FieldProps } from "./types";

export interface TextFieldProps extends FieldProps {
  label: string;
  /** Over the field (the default), inside its box before the text, or for screen readers alone. */
  labelStyle?: "above" | "inline" | "hidden";
  placeholder?: string;
  value?: string;
  variant?: "shortText" | "longText" | "number";
  onChange?: (value: string) => void;
}

export default function TextField({
  id,
  label,
  labelStyle,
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
  const fold = useCollapsedField(id, text, ids.control, locked || form.answered);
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
  if (!fold.drawn) return null;
  return (
    <FieldShell
      view="TextField"
      ids={ids}
      label={label}
      labelStyle={labelStyle}
      after={fold.links.length > 0 ? <FieldLinks links={fold.links} /> : undefined}
      description={description}
      required={required}
      failing={failing}
      held={form.held}
      answer={form.answered ? text : undefined}
      density={density}
      as="label"
      className={undefined}
      fieldRef={form.ref}
    >
      <div className={fold.hide ? "uc-field-row" : undefined}>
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
        {fold.hide ? (
          <button
            type="button"
            className="uc-field-hide"
            aria-label={`Remove ${label}`}
            title={`Remove ${label}`}
            onClick={() => {
              change("");
              fold.hide?.();
            }}
          >
            <X aria-hidden="true" />
          </button>
        ) : null}
      </div>
    </FieldShell>
  );
}
