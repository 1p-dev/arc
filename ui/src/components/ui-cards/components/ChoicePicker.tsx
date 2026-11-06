/**
 * ChoicePicker: one or several of a list of options, as chips (one tab stop
 * with roving focus; each chip owns its selected fill) or as a list of radio
 * or tick rows (the shadcn RadioGroup and Checkbox, which carry their own
 * keyboard behaviour). `allowCustom` adds an own-answer option with a text
 * field; `max` holds the count and `filterable` adds a filter box.
 *
 * The answer's shape follows the field: `multipleSelection` answers with a
 * list; one choice answers with a string, the type a card seeds a single
 * choice with (`""`, the form and the options alike), so the door's
 * seeded-type check takes the press. A single choice bound to a list (A2UI's
 * own shape, which a card composed by hand may seed) keeps answering with a
 * list.
 *
 * `displayStyle: "files"` is a list of files the agent prepared, which the
 * person opens or takes off and never adds to: a view of its own
 * (FileChips.tsx), drawn in place of the picks from a chunk of its own.
 */
import { Suspense, useId, useMemo, useState } from "react";
import { Plus } from "lucide-react";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { FieldShell } from "./field";
import { useFieldIds } from "./field-ids";
import { useFormField } from "./form-context-b";
import { useRovingGroup } from "./roving";
import { choiceOptions, failingChecks, weightStyle, type ChoiceOption, type ComponentProps, type FieldProps } from "./types";

export interface ChoicePickerProps extends FieldProps {
  options: ChoiceOption[];
  /** The pick: a list for `multipleSelection`; a string for one choice, or a list of one where the card binds it to a list. */
  value: string | string[];
  variant?: "multipleSelection" | "mutuallyExclusive";
  displayStyle?: "checkbox" | "chips" | "files";
  filterable?: boolean;
  allowCustom?: boolean;
  min?: number;
  max?: number;
  onChange?: (value: string | string[]) => void;
}

const CUSTOM = "\u0000custom";

/**
 * A list of files' chips, loaded the first time a card offers files: most cards hold none, and the cards chunk had
 * almost no room left under its gate. Through the app's retry policy, as the vault field's long shape is, so a chunk
 * gone after a deploy does not take the card down.
 */
const FileChips = lazyWithRetry(() => import("./FileChips"));

export default function ChoicePicker(props: ComponentProps<ChoicePickerProps>) {
  if (props.displayStyle !== "files") return <ChoicePicks {...props} />;
  // A list that offers no files (an email with nothing attached) draws nothing and never loads the chips.
  if (choiceOptions(props.options).length === 0) return null;
  return (
    <Suspense fallback={<FilesLoading label={props.label} />}>
      <FileChips {...props} />
    </Suspense>
  );
}

/**
 * The room a list of files takes while its chips load: its label and one row of chips' height, quiet and with no file
 * named, so neither the card below it moves nor a bare name shows before its chip can.
 */
function FilesLoading({ label }: { label?: string }) {
  return (
    <div className="uc-field" data-view="ChoicePicker" data-loading="" aria-busy="true">
      {label ? (
        <div className="uc-field-head">
          <span className="uc-field-label">{label}</span>
        </div>
      ) : null}
      <div className="uc-files-loading" />
    </div>
  );
}

/** The picks: chips, radios or ticks. */
function ChoicePicks({
  id,
  label,
  description,
  required,
  options,
  value,
  variant,
  displayStyle,
  filterable,
  allowCustom,
  min,
  max,
  checks,
  onChange,
  accessibility,
  weight,
  readOnly: hostReadOnly,
  density,
}: ComponentProps<ChoicePickerProps>) {
  const multiple = variant === "multipleSelection";
  const chips = displayStyle === "chips";
  const failing = failingChecks(checks);
  const customId = useId();
  const all = useMemo(() => choiceOptions(options), [options]);
  const selected = useMemo(
    () => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : typeof value === "string" && value ? [value] : []),
    [value],
  );
  const listShaped = multiple || Array.isArray(value);
  const answer = (picked: string[]): string | string[] => (listShaped ? picked : (picked[0] ?? ""));
  const known = useMemo(() => new Set(all.map((option) => option.value)), [all]);
  const customValue = selected.find((item) => !known.has(item)) ?? "";
  const [customOpen, setCustomOpen] = useState(customValue.length > 0);
  const [filter, setFilter] = useState("");
  const limit = typeof max === "number" && Number.isFinite(max) && max >= 1 ? Math.floor(max) : undefined;
  const atLimit = multiple && limit !== undefined && selected.length >= limit;
  const shown = filter ? all.filter((option) => option.label.toLowerCase().includes(filter.toLowerCase())) : all;
  const customOn = allowCustom === true && (customOpen || customValue.length > 0);
  // Inside a FormFlow: the submit carries the selection, and `required` or `min` hold it until enough is chosen.
  const need = Math.max(required === true ? 1 : 0, typeof min === "number" && Number.isFinite(min) ? Math.floor(min) : 0);
  const form = useFormField(id, {
    getValue: () => answer(selected),
    blocking: () => selected.length < need || failing.length > 0,
    instant: !multiple,
  });
  const ids = useFieldIds(description, failing, form.held);
  const readOnly = hostReadOnly || form.locked;
  // Answered: the chosen options' labels (an own answer as typed), the others gone.
  const readBack = form.answered ? selected.map((item) => all.find((option) => option.value === item)?.label ?? item).join(", ") : undefined;

  const emit = (next: string[]) => {
    onChange?.(answer(next));
    form.changed();
  };
  const pick = (optionValue: string) => {
    if (readOnly) return;
    if (optionValue === CUSTOM) {
      if (multiple) {
        if (customOn) {
          setCustomOpen(false);
          emit(selected.filter((item) => known.has(item)));
        } else if (!atLimit) {
          setCustomOpen(true);
        }
      } else {
        setCustomOpen(true);
        emit(customValue ? [customValue] : []);
      }
      return;
    }
    if (!multiple) {
      setCustomOpen(false);
      emit([optionValue]);
      return;
    }
    if (selected.includes(optionValue)) {
      emit(selected.filter((item) => item !== optionValue));
    } else if (!atLimit) {
      emit([...selected, optionValue]);
    }
  };
  const typeCustom = (text: string) => {
    const rest = multiple ? selected.filter((item) => known.has(item)) : [];
    emit(text ? [...rest, text] : rest);
  };

  const rovingIds = useMemo(() => [...shown.map((option) => option.value), ...(allowCustom ? [CUSTOM] : [])], [shown, allowCustom]);
  const firstSelected = customOn && !selected.some((item) => known.has(item)) ? CUSTOM : selected.find((item) => known.has(item));
  const bind = useRovingGroup(rovingIds, firstSelected, readOnly, pick, { nativeActivation: true });
  const customBind = allowCustom ? bind(CUSTOM) : null;

  const groupProps = {
    role: multiple ? "group" : "radiogroup",
    "aria-labelledby": label ? ids.label : undefined,
    "aria-label": accessibility?.label,
    "aria-describedby": ids.describedBy,
    "aria-required": required || (typeof min === "number" && min >= 1) ? true : undefined,
    "aria-invalid": failing.length > 0 || form.held ? true : undefined,
  };

  const customField = customOn ? (
    <div className="uc-custom">
      <Input
        id={customId}
        className="uc-input"
        value={customValue}
        disabled={readOnly}
        onChange={(event) => typeCustom(event.target.value)}
        aria-label="Your own answer"
        autoComplete="off"
      />
    </div>
  ) : null;

  const filterField = filterable ? (
    <Input className="uc-input" value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="Filter" aria-label="Filter options" autoComplete="off" />
  ) : null;

  const count =
    multiple && limit !== undefined ? (
      <span className="uc-tnum">
        {selected.length}/{limit}
      </span>
    ) : undefined;

  if (chips) {
    return (
      <FieldShell view="ChoicePicker" ids={ids} label={label} description={description} required={required} failing={failing} held={form.held} answer={readBack} density={density} as="group" value={count} fieldRef={form.ref}>
        <div style={weightStyle(weight)}>
          {filterField}
          <div {...groupProps} className="uc-chips" style={filterField ? { marginTop: 6 } : undefined}>
            {shown.map((option) => {
              const on = selected.includes(option.value);
              const off = readOnly || (atLimit && !on);
              const b = bind(option.value);
              return (
                <button
                  key={option.value}
                  type="button"
                  role={multiple ? "checkbox" : "radio"}
                  className="uc-chip"
                  aria-checked={on}
                  aria-disabled={off ? true : undefined}
                  title={option.description}
                  tabIndex={b.tabIndex}
                  ref={b.ref}
                  onKeyDown={b.onKeyDown}
                  onFocus={b.onFocus}
                  onClick={() => {
                    if (!off) pick(option.value);
                  }}
                >
                  <span>{option.label}</span>
                </button>
              );
            })}
            {customBind ? (
              <button
                type="button"
                role={multiple ? "checkbox" : "radio"}
                className="uc-chip"
                aria-checked={customOn}
                aria-disabled={readOnly || (atLimit && !customOn) ? true : undefined}
                tabIndex={customBind.tabIndex}
                ref={customBind.ref}
                onKeyDown={customBind.onKeyDown}
                onFocus={customBind.onFocus}
                onClick={() => {
                  if (!(readOnly || (atLimit && !customOn))) pick(CUSTOM);
                }}
              >
                <Plus className="uc-icon" aria-hidden="true" strokeWidth={2} />
                <span>Other</span>
              </button>
            ) : null}
          </div>
          {customField}
        </div>
      </FieldShell>
    );
  }

  if (!multiple) {
    const current = customOn && !selected.some((item) => known.has(item)) ? CUSTOM : (selected.find((item) => known.has(item)) ?? "");
    return (
      <FieldShell view="ChoicePicker" ids={ids} label={label} description={description} required={required} failing={failing} held={form.held} answer={readBack} density={density} as="group" value={count} fieldRef={form.ref}>
        <div style={weightStyle(weight)}>
          {filterField}
          <RadioGroup
            {...groupProps}
            className="uc-options"
            value={current}
            disabled={readOnly}
            onValueChange={(next) => pick(next)}
            style={filterField ? { marginTop: 6 } : undefined}
          >
            {shown.map((option) => (
              <div key={option.value} className="uc-check" data-disabled={readOnly ? "true" : undefined}>
                <RadioGroupItem id={`${ids.control}-${option.value}`} value={option.value} className="uc-radio" />
                <Label htmlFor={`${ids.control}-${option.value}`} className="uc-check-label">
                  {option.label}
                  {option.description ? <span className="uc-check-desc">{option.description}</span> : null}
                </Label>
              </div>
            ))}
            {allowCustom ? (
              <div className="uc-check" data-disabled={readOnly ? "true" : undefined}>
                <RadioGroupItem id={`${ids.control}-custom`} value={CUSTOM} className="uc-radio" />
                <Label htmlFor={`${ids.control}-custom`} className="uc-check-label">
                  Other
                </Label>
              </div>
            ) : null}
          </RadioGroup>
          {customField}
        </div>
      </FieldShell>
    );
  }

  return (
    <FieldShell view="ChoicePicker" ids={ids} label={label} description={description} required={required} failing={failing} held={form.held} answer={readBack} density={density} as="group" value={count} fieldRef={form.ref}>
      <div style={weightStyle(weight)}>
        {filterField}
        <div {...groupProps} className="uc-options" style={filterField ? { marginTop: 6 } : undefined}>
          {shown.map((option) => {
            const on = selected.includes(option.value);
            const off = readOnly || (atLimit && !on);
            return (
              <div key={option.value} className="uc-check" data-disabled={off ? "true" : undefined}>
                <Checkbox
                  id={`${ids.control}-${option.value}`}
                  className="uc-checkbox"
                  checked={on}
                  disabled={off}
                  onCheckedChange={() => pick(option.value)}
                />
                <Label htmlFor={`${ids.control}-${option.value}`} className="uc-check-label">
                  {option.label}
                  {option.description ? <span className="uc-check-desc">{option.description}</span> : null}
                </Label>
              </div>
            );
          })}
          {allowCustom ? (
            <div className="uc-check" data-disabled={readOnly || (atLimit && !customOn) ? "true" : undefined}>
              <Checkbox
                id={`${ids.control}-custom`}
                className="uc-checkbox"
                checked={customOn}
                disabled={readOnly || (atLimit && !customOn)}
                onCheckedChange={() => pick(CUSTOM)}
              />
              <Label htmlFor={`${ids.control}-custom`} className="uc-check-label">
                Other
              </Label>
            </div>
          ) : null}
        </div>
        {customField}
      </div>
    </FieldShell>
  );
}
