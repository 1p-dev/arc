/**
 * Slider: a number between `min` and `max`, its value shown beside the label
 * in tabular figures. Composed from the Radix slider the shadcn Slider wraps,
 * because the wrapper gives no way to name the thumb (the element a screen
 * reader lands on); the track, range and thumb are restyled in styles/components.css.
 */
import * as SliderPrimitive from "@radix-ui/react-slider";
import { FieldShell } from "./field";
import { useFieldIds } from "./field-ids";
import { useFormField } from "./form-context-b";
import { failingChecks, weightStyle, type ComponentProps, type FieldProps } from "./types";

export interface SliderProps extends FieldProps {
  min?: number;
  max: number;
  value: number;
  onChange?: (value: number) => void;
}

/** Whole steps across an integer range; tenths or hundredths when the range is fractional or tiny. */
function stepFor(low: number, high: number): number {
  const range = high - low;
  if (Number.isInteger(low) && Number.isInteger(high) && range >= 2) return 1;
  if (range >= 1) return 0.1;
  return 0.01;
}

export default function Slider({ id, label, description, required, min, max, value, checks, onChange, accessibility, weight, readOnly, density }: ComponentProps<SliderProps>) {
  const failing = failingChecks(checks);
  const ids = useFieldIds(description, failing);
  const low = typeof min === "number" && Number.isFinite(min) ? min : 0;
  const high = typeof max === "number" && Number.isFinite(max) && max > low ? max : low + 100;
  const current = typeof value === "number" && Number.isFinite(value) ? Math.min(high, Math.max(low, value)) : low;
  const step = stepFor(low, high);
  // A slider always holds a number, so `required` never blocks on its own; only a failing check does.
  const form = useFormField(id, { getValue: () => current, blocking: () => failing.length > 0 });
  const locked = readOnly || form.locked;
  return (
    <FieldShell
      view="Slider"
      ids={ids}
      label={label}
      description={description}
      required={required}
      failing={failing}
      density={density}
      as="group"
      value={current.toLocaleString()}
      answer={form.answered ? current.toLocaleString() : undefined}
      fieldRef={form.ref}
    >
      <SliderPrimitive.Root
        className="uc-slider relative flex w-full touch-none select-none items-center"
        style={weightStyle(weight)}
        min={low}
        max={high}
        step={step}
        value={[current]}
        disabled={locked}
        onValueChange={(next) => {
          if (typeof next[0] !== "number") return;
          onChange?.(next[0]);
          form.changed();
        }}
      >
        <SliderPrimitive.Track className="relative w-full grow overflow-hidden">
          <SliderPrimitive.Range className="absolute h-full" />
        </SliderPrimitive.Track>
        <SliderPrimitive.Thumb
          className="block"
          aria-labelledby={label ? ids.label : undefined}
          aria-label={accessibility?.label ?? (label ? undefined : "Value")}
          aria-describedby={ids.describedBy}
          aria-required={required ? true : undefined}
          aria-invalid={failing.length > 0 ? true : undefined}
        />
      </SliderPrimitive.Root>
    </FieldShell>
  );
}
