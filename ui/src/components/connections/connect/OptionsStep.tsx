import { useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { fieldShown, type ConnectionField, type ConnectionStep, type FieldValues } from "../connection-model";
import { tileLabel, type Brand } from "./brand-model";
import { FieldInput } from "./fields";

/**
 * The choices: products as tiles with their marks, two-way choices as a switch
 * between two, and what most people never need behind "More options".
 */
export function OptionsStep({
  brand,
  step,
  values,
  onChange,
}: {
  brand: Brand;
  step: ConnectionStep;
  values: FieldValues;
  onChange: (id: string, value: FieldValues[string]) => void;
}) {
  const [more, setMore] = useState(false);
  const shown = step.form.fields.filter((field) => fieldShown(field, values));
  const main = shown.filter((field) => !field.advanced);
  const advanced = shown.filter((field) => field.advanced);
  const advancedOptions = shown.filter((field) => field.type === "multi-choice" && field.options?.some((option) => option.advanced));
  const hasMore = advanced.length > 0 || advancedOptions.length > 0;

  const draw = (field: ConnectionField, onlyAdvanced = false) => (
    <StepField
      key={`${field.id}${onlyAdvanced ? "-more" : ""}`}
      brand={brand}
      field={field}
      value={values[field.id]}
      onlyAdvanced={onlyAdvanced}
      onChange={(value) => onChange(field.id, value)}
    />
  );

  return (
    <div className="space-y-6">
      {main.map((field) => draw(field))}
      {hasMore && (
        <div className="border-t border-[hsl(var(--divider))]">
          <button
            type="button"
            className="flex w-full items-center justify-between gap-2 py-3 text-left text-sm font-medium"
            aria-expanded={more}
            onClick={() => setMore((open) => !open)}
          >
            More options
            <ChevronDown className={cn("h-4 w-4 text-muted-foreground transition-transform", more && "rotate-180")} aria-hidden="true" />
          </button>
          {more && (
            <div className="space-y-5 pt-1">
              {advancedOptions.map((field) => draw(field, true))}
              {advanced.map((field) => draw(field))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function StepField({
  brand,
  field,
  value,
  onlyAdvanced,
  onChange,
}: {
  brand: Brand;
  field: ConnectionField;
  value: FieldValues[string] | undefined;
  onlyAdvanced: boolean;
  onChange: (value: FieldValues[string]) => void;
}) {
  if (field.type === "multi-choice") {
    return <ChoiceTiles brand={brand} field={field} value={value} onlyAdvanced={onlyAdvanced} onChange={onChange} />;
  }
  if (field.type === "choice" && (field.options?.length ?? 0) === 2) {
    return <Segmented field={field} value={value} onChange={onChange} />;
  }
  if (field.type === "confirm") {
    return (
      // A line parts it from the field above; the first field has none above it.
      <div className="flex items-start justify-between gap-4 border-[hsl(var(--divider))] [&:not(:first-child)]:border-t [&:not(:first-child)]:pt-4">
        <div className="space-y-1">
          <Label htmlFor={`connection-field-${field.id}`} className="text-sm font-medium">{field.label}</Label>
          {field.description && <p className="text-xs text-muted-foreground">{field.description}</p>}
        </div>
        <Switch
          id={`connection-field-${field.id}`}
          checked={value === true}
          onCheckedChange={onChange}
          className="data-[state=checked]:bg-[var(--brand)]"
        />
      </div>
    );
  }
  return <FieldInput field={field} value={value} onChange={onChange} />;
}

/** A choice of several, as tiles; with the provider's marks when it has them. */
function ChoiceTiles({
  brand,
  field,
  value,
  onlyAdvanced,
  onChange,
}: {
  brand: Brand;
  field: ConnectionField;
  value: FieldValues[string] | undefined;
  onlyAdvanced: boolean;
  onChange: (value: FieldValues[string]) => void;
}) {
  const picked = Array.isArray(value) ? value : [];
  const options = (field.options ?? []).filter((option) => Boolean(option.advanced) === onlyAdvanced);
  if (options.length === 0) return null;
  const everyValue = options.map((option) => option.value);
  const allPicked = everyValue.every((entry) => picked.includes(entry));
  const toggle = (entry: string) =>
    onChange(picked.includes(entry) ? picked.filter((current) => current !== entry) : [...picked, entry]);

  return (
    <fieldset className="space-y-3">
      <div className="flex items-end justify-between gap-3">
        <div className="space-y-1">
          <legend className="text-sm font-medium">{onlyAdvanced ? "Also available" : field.label}</legend>
          {!onlyAdvanced && field.description && <p className="text-xs text-muted-foreground">{field.description}</p>}
        </div>
        {!onlyAdvanced && options.length > 2 && (
          <button
            type="button"
            className="shrink-0 text-xs font-medium text-[var(--brand)] hover:underline"
            onClick={() =>
              onChange(allPicked ? picked.filter((entry) => !everyValue.includes(entry)) : [...new Set([...picked, ...everyValue])])
            }
          >
            {allPicked ? "Clear" : "Choose all"}
          </button>
        )}
      </div>
      <div className={cn("grid gap-2", onlyAdvanced ? "grid-cols-1" : "grid-cols-2 sm:grid-cols-3")}>
        {options.map((option) => {
          const on = picked.includes(option.value);
          const icon = brand.optionIcons[option.value];
          return (
            <button
              key={option.value}
              type="button"
              role="checkbox"
              aria-checked={on}
              onClick={() => toggle(option.value)}
              className={cn(
                "relative flex min-h-14 items-center gap-2.5 rounded-xl border px-3 py-2.5 text-left text-sm transition-colors",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]",
                on ? "border-[var(--brand)] bg-[color-mix(in_srgb,var(--brand)_8%,transparent)]" : "hover:bg-muted/60",
              )}
            >
              {icon && (
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-black/5 bg-white">
                  <img src={icon} alt="" className="h-5 w-5" />
                </span>
              )}
              <span className="min-w-0 flex-1">
                <span className="block font-medium leading-tight">{tileLabel(option.label, brand.name)}</span>
                {option.description && <span className="mt-0.5 block text-xs text-muted-foreground">{option.description}</span>}
              </span>
              <span
                className={cn(
                  "flex h-4 w-4 shrink-0 items-center justify-center rounded-full border",
                  on ? "border-[var(--brand)] bg-[var(--brand)] text-white" : "border-muted-foreground/40",
                )}
                aria-hidden="true"
              >
                {on && <Check className="h-3 w-3" />}
              </span>
            </button>
          );
        })}
      </div>
    </fieldset>
  );
}

/** A choice between two, side by side. */
function Segmented({
  field,
  value,
  onChange,
}: {
  field: ConnectionField;
  value: FieldValues[string] | undefined;
  onChange: (value: FieldValues[string]) => void;
}) {
  const current = typeof value === "string" ? value : "";
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium">{field.label}</legend>
      <div role="radiogroup" aria-label={field.label} className="grid grid-cols-2 gap-1 rounded-xl bg-muted p-1">
        {(field.options ?? []).map((option) => {
          const on = current === option.value;
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={on}
              onClick={() => onChange(option.value)}
              className={cn(
                "rounded-lg px-3 py-2 text-sm font-medium transition-colors",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]",
                on ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {option.label}
            </button>
          );
        })}
      </div>
      {field.description && <p className="text-xs text-muted-foreground">{field.description}</p>}
    </fieldset>
  );
}
