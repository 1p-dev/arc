/**
 * Segmented: two or more short states in one grouped track, the height of a
 * regular button (34 px, segments 28 px inside it), one radio-style tab stop
 * with arrow keys. The thumb belongs to the track (DECISIONS 28a): the track
 * measures the chosen segment and animates the thumb's position and width
 * with a bounce-0 spring of about 250 ms on a layer below the labels, so it
 * never overlaps a neighbour and the words only change colour. Built on the
 * shadcn ToggleGroup (Radix), which carries the roles and the roving focus.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { motion } from "framer-motion";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { FieldShell } from "./field";
import { useFieldIds } from "./field-ids";
import { useFormField } from "./form-context-b";
import { SPRING_QUICK, useReduce } from "./motion";
import { failingChecks, weightStyle, type ChoiceOption, type ComponentProps, type FieldProps } from "./types";

export interface SegmentedProps extends FieldProps {
  options: ChoiceOption[];
  value: string;
  onChange?: (value: string) => void;
}

export default function Segmented({ id, label, description, required, options, value, checks, onChange, accessibility, weight, readOnly, density }: ComponentProps<SegmentedProps>) {
  const reduce = useReduce();
  const failing = failingChecks(checks);
  const ids = useFieldIds(description, failing);
  const items = useMemo(
    () => (Array.isArray(options) ? options.filter((option) => option && typeof option.value === "string" && typeof option.label === "string") : []),
    [options],
  );
  const values = useMemo(() => items.map((option) => option.value), [items]);
  const current = typeof value === "string" && values.includes(value) ? value : (values[0] ?? "");
  // A segmented control always shows a chosen word, so only a failing check holds a submit; one press is an answer.
  const form = useFormField(id, { getValue: () => current, blocking: () => failing.length > 0, instant: true });
  const locked = readOnly || form.locked;
  const track = useRef<HTMLDivElement>(null);
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [thumb, setThumb] = useState<{ x: number; width: number } | null>(null);

  const measure = useCallback(() => {
    const el = refs.current[current];
    if (!el || !track.current) return;
    setThumb({ x: el.offsetLeft, width: el.offsetWidth });
  }, [current]);

  useLayoutEffect(() => {
    measure();
  }, [measure, items]);

  useEffect(() => {
    if (!("ResizeObserver" in window) || !track.current) return;
    const observer = new ResizeObserver(() => measure());
    observer.observe(track.current);
    return () => observer.disconnect();
  }, [measure]);

  const choose = (next: string) => {
    if (locked || !next || next === current) return;
    onChange?.(next);
    form.changed();
  };

  const onKeyDown = (option: string) => (event: KeyboardEvent<HTMLButtonElement>) => {
    if (locked) return;
    const index = values.indexOf(option);
    let next: string | undefined;
    switch (event.key) {
      case "ArrowRight":
      case "ArrowDown":
        next = values[(index + 1) % values.length];
        break;
      case "ArrowLeft":
      case "ArrowUp":
        next = values[(index - 1 + values.length) % values.length];
        break;
      case "Home":
        next = values[0];
        break;
      case "End":
        next = values[values.length - 1];
        break;
      default:
        return;
    }
    event.preventDefault();
    if (next !== undefined) {
      choose(next);
      refs.current[next]?.focus();
    }
  };

  return (
    <FieldShell ids={ids} label={label} description={description} required={required} failing={failing} density={density} as="group">
      <div style={weightStyle(weight)}>
        <ToggleGroup
          ref={track}
          type="single"
          value={current}
          onValueChange={(next) => choose(next)}
          disabled={locked}
          className="uc-seg"
          aria-labelledby={label ? ids.label : undefined}
          aria-label={accessibility?.label}
          aria-describedby={ids.describedBy}
          aria-required={required ? true : undefined}
        >
          {thumb ? (
            <motion.span
              className="uc-seg-thumb"
              aria-hidden="true"
              initial={false}
              animate={{ x: thumb.x, width: thumb.width }}
              transition={reduce ? { duration: 0 } : SPRING_QUICK}
            />
          ) : null}
          {items.map((option) => (
            <ToggleGroupItem
              key={option.value}
              value={option.value}
              className="uc-seg-item"
              ref={(el) => {
                refs.current[option.value] = el;
              }}
              onKeyDown={onKeyDown(option.value)}
              tabIndex={locked ? -1 : option.value === current ? 0 : -1}
            >
              {option.label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>
    </FieldShell>
  );
}
