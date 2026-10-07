/**
 * PLACEHOLDER until the components-a lane merges (planning/ui-cards/BUILD.md S8).
 * Unstyled: only the structure the host needs to prove the contract.
 */
import { useId } from "react";
import type { ComponentProps } from "./contract";

export type TextFieldProps = {
  label?: string;
  value?: string;
  placeholder?: string;
  description?: string;
  required?: boolean;
  textFieldType?: string;
};

export default function TextField({
  label,
  value,
  placeholder,
  description,
  required,
  readOnly,
  onChange,
}: ComponentProps<TextFieldProps>) {
  const id = useId();
  const describedBy = description ? `${id}-description` : undefined;
  return (
    <div data-view="TextField" className="flex min-w-0 flex-col gap-1">
      <label htmlFor={id} className="text-xs">
        {typeof label === "string" ? label : ""}
      </label>
      <input
        id={id}
        type="text"
        value={typeof value === "string" ? value : ""}
        placeholder={typeof placeholder === "string" ? placeholder : undefined}
        required={required === true}
        readOnly={readOnly || !onChange}
        aria-describedby={describedBy}
        onChange={(event) => onChange?.(event.target.value)}
        className="box-border w-full rounded-md border px-2 py-1 text-sm"
      />
      {description ? (
        <p id={describedBy} className="m-0 text-xs text-muted-foreground">
          {description}
        </p>
      ) : null}
    </div>
  );
}
