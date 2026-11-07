/**
 * TextField: one line, several lines, formatted text or a number, with the
 * question as its label and the helper text under it. Built on the shadcn
 * Input and Textarea, restyled to the inset hairline; `readOnly` disables it.
 * `markdown` draws the rich editor (`RichTextField`), loaded on first use so
 * the editor stays out of the cards chunk; until it arrives the field shows a
 * read-only textarea of the same Markdown. Its label may sit inside its box or
 * be for screen readers alone (`labelStyle`, components/field.tsx), and it may
 * start closed behind a link inside the box of the field before it
 * (`collapsed`, components/collapsed-fields.ts), as an email's Cc in its To line.
 */
import { Suspense } from "react";
import { X } from "lucide-react";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useContext, useEffect } from "react";
import { CardChangedContext } from "../host/live-sync";
import { useCollapsedField } from "./collapsed-fields";
import { FieldLinks, FieldShell } from "./field";
import { useFieldIds } from "./field-ids";
import { useFormField } from "./form-context-b";
import { failingChecks, weightStyle, type ComponentProps, type FieldProps } from "./types";

const RichTextField = lazyWithRetry(() => import("./RichTextField"));

export interface TextFieldProps extends FieldProps {
  label: string;
  /** Over the field (the default), inside its box before the text, or for screen readers alone. */
  labelStyle?: "above" | "inline" | "hidden";
  placeholder?: string;
  value?: string;
  variant?: "shortText" | "longText" | "markdown" | "number";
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
  // A press that needs this field's text held back (`Button.notes`): marked as needed until it holds text, focused.
  const edits = useContext(CardChangedContext);
  const needed = edits.held === id && text.trim() === "";
  const held = form.held || needed;
  const ids = useFieldIds(description, failing, held);
  useEffect(() => {
    if (edits.held === id) document.getElementById(ids.control)?.focus();
  }, [edits.held, id, ids.control]);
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
    "aria-required": required || edits.held === id ? true : undefined,
    "aria-invalid": failing.length > 0 || held ? true : undefined,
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
      description={description}
      required={required}
      failing={failing}
      held={held}
      answer={form.answered ? text : undefined}
      density={density}
      as={variant === "markdown" ? "group" : "label"}
      className={undefined}
      fieldRef={form.ref}
    >
      <div
        className={fold.hide || fold.links.length > 0 ? "uc-field-row" : undefined}
        data-boxed={fold.links.length > 0 && labelStyle !== "inline" ? "" : undefined}
      >
        <div style={weightStyle(weight)}>
          {variant === "markdown" ? (
            <Suspense fallback={<Textarea {...shared} rows={6} readOnly />}>
              <RichTextField
                id={ids.control}
                value={text}
                disabled={locked}
                placeholder={shared.placeholder}
                describedBy={ids.describedBy}
                labelledBy={label ? ids.label : undefined}
                label={accessibility?.label}
                onChange={change}
              />
            </Suspense>
          ) : variant === "longText" ? (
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
        {/* The links to the fields behind this one, inside its box at its end: the text stops short of them. */}
        {fold.links.length > 0 ? <FieldLinks links={fold.links} /> : null}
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
