/**
 * CheckBox: a tick box with its label beside it. Built on the shadcn Checkbox
 * (Radix), which carries the role, the checked state and Space to toggle.
 */
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { CircleAlert } from "lucide-react";
import { AnsweredField, RequiredLine } from "./field";
import { useFieldIds } from "./field-ids";
import { useFormField } from "./form-context-b";
import { failingChecks, weightStyle, type ComponentProps, type FieldProps } from "./types";

export interface CheckBoxProps extends FieldProps {
  label: string;
  value: boolean;
  onChange?: (value: boolean) => void;
}

export default function CheckBox({ id, label, description, required, value, checks, onChange, accessibility, weight, readOnly, density }: ComponentProps<CheckBoxProps>) {
  const failing = failingChecks(checks);
  const ticked = value === true;
  const form = useFormField(id, {
    getValue: () => ticked,
    blocking: () => (required === true && !ticked) || failing.length > 0,
  });
  const ids = useFieldIds(description, failing, form.held);
  const locked = readOnly || form.locked;
  if (form.answered) return <AnsweredField view="CheckBox" label={label} answer={ticked ? "Yes" : "No"} fieldRef={form.ref} />;
  return (
    <div ref={form.ref} className="uc-field" data-view="CheckBox" data-density={density} style={weightStyle(weight)}>
      <div className="uc-check" data-disabled={locked ? "true" : undefined}>
        <Checkbox
          id={ids.control}
          className="uc-checkbox"
          checked={ticked}
          disabled={locked}
          onCheckedChange={(checked) => {
            onChange?.(checked === true);
            form.changed();
          }}
          aria-required={required ? true : undefined}
          aria-invalid={failing.length > 0 || form.held ? true : undefined}
          aria-describedby={ids.describedBy}
          aria-label={accessibility?.label}
        />
        <Label htmlFor={ids.control} id={ids.label} className="uc-check-label">
          {label}
          {description ? (
            <span className="uc-check-desc" id={ids.description}>
              {description}
            </span>
          ) : null}
        </Label>
      </div>
      {failing.length > 0 || required ? (
        <div id={ids.checks} role="status" className="uc-field-checks">
          {failing.map((check, index) => (
            <p className="uc-field-check" key={index}>
              <CircleAlert className="uc-icon" data-size="sm" aria-hidden="true" />
              {check.message}
            </p>
          ))}
          {form.held && failing.length === 0 ? <RequiredLine /> : null}
        </div>
      ) : null}
    </div>
  );
}
