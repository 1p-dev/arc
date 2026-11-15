import type { ReactNode } from "react";

import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { ENGRAM_FIELD_CLASS, ENGRAM_ROW_CLASS } from "./engram-classes";

/**
 * A settings row, the house's anatomy (ui-design, the settings group): the
 * name and one line of help on the left, the control at the right (under the
 * words on a phone).
 */
export function SettingRow({
  label,
  description,
  control,
  className,
}: {
  label: ReactNode;
  description: ReactNode;
  control?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn(ENGRAM_ROW_CLASS, "flex flex-wrap items-center justify-between gap-x-6 gap-y-3", className)}>
      <div className="min-w-0 flex-1 basis-64">
        {label}
        <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
      </div>
      {control}
    </div>
  );
}

/**
 * An on/off setting. The whole row is its label, so a press anywhere on the
 * words toggles it: on a phone that is the 44px target the switch alone is not.
 */
export function ToggleSetting({
  id,
  label,
  description,
  checked,
  disabled,
  onCheckedChange,
}: {
  id: string;
  label: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <label
      htmlFor={id}
      className={cn(ENGRAM_ROW_CLASS, "flex items-center justify-between gap-6", disabled ? "cursor-not-allowed" : "cursor-pointer")}
    >
      <span className="min-w-0">
        <span id={`${id}-label`} className="block text-sm font-medium text-foreground">{label}</span>
        <span id={`${id}-description`} className="mt-0.5 block text-xs text-muted-foreground">{description}</span>
      </span>
      <Switch
        id={id}
        name={id}
        aria-labelledby={`${id}-label`}
        aria-describedby={`${id}-description`}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onCheckedChange}
      />
    </label>
  );
}

/** A whole number within a range, with its unit; out of range, it says the range and Save focuses it. */
export function NumberSetting({
  id,
  label,
  description,
  value,
  min,
  max,
  suffix,
  onChange,
}: {
  id: string;
  label: string;
  description: string;
  value: number;
  min: number;
  max: number;
  suffix: string;
  onChange: (value: number) => void;
}) {
  const invalid = !Number.isInteger(value) || value < min || value > max;
  const errorId = `${id}-error`;
  return (
    <SettingRow
      label={<Label htmlFor={id} className="text-sm font-medium text-foreground">{label}</Label>}
      description={description}
      control={
        <div className="grid justify-items-start gap-1 sm:justify-items-end">
          <div className="flex items-center gap-2">
            <Input
              id={id}
              name={id}
              type="number"
              autoComplete="off"
              min={min}
              max={max}
              value={value}
              aria-invalid={invalid}
              aria-describedby={invalid ? errorId : undefined}
              onChange={(event) => onChange(Number(event.target.value))}
              className={cn(
                ENGRAM_FIELD_CLASS,
                "w-24 text-right",
                invalid && "border-destructive focus-visible:ring-destructive/30",
              )}
            />
            <span className="w-16 text-xs text-muted-foreground">{suffix}</span>
          </div>
          {invalid ? (
            <p id={errorId} role="alert" className="max-w-44 text-[10px] text-destructive sm:text-right">
              Enter a whole number from {min.toLocaleString()} to {max.toLocaleString()}.
            </p>
          ) : null}
        </div>
      }
    />
  );
}
