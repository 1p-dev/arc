import { useId, useState } from "react";
import { Input } from "@/components/ui/input";
import type { WholeRange } from "./compaction-limits";
import { parseWhole, rangeProblem } from "./compaction-text";
import { formatExactTokens } from "@/lib/exact-tokens";

/**
 * A whole number the person types, saved when they leave the field or press
 * Enter, never on each key. A value out of range is not sent: the field says
 * what it takes and keeps the text so it can be corrected. A new `value` from
 * outside (the writer's answer, a reset) replaces the text.
 */
export function WholeNumberField({
  value,
  range,
  suffix,
  label,
  disabled,
  onCommit,
}: {
  value: number;
  range: WholeRange;
  /** The unit after the box: "%" or "tokens". */
  suffix: string;
  /** What the box is for, since it has no visible label of its own. */
  label: string;
  disabled?: boolean;
  onCommit: (value: number) => void;
}) {
  const problemId = useId();
  const [text, setText] = useState(formatExactTokens(value));
  const [shownValue, setShownValue] = useState(value);
  const [problem, setProblem] = useState(false);
  if (shownValue !== value) {
    setShownValue(value);
    setText(formatExactTokens(value));
    setProblem(false);
  }

  const commit = () => {
    const parsed = parseWhole(text, range);
    if (parsed === null) {
      setProblem(true);
      return;
    }
    setProblem(false);
    if (parsed === value) setText(formatExactTokens(value));
    else onCommit(parsed);
  };

  return (
    <div className="min-w-0">
      <div className="flex items-center gap-2">
        <Input
          type="text"
          inputMode="numeric"
          autoComplete="off"
          value={text}
          disabled={disabled}
          aria-label={label}
          aria-invalid={problem || undefined}
          aria-describedby={problem ? problemId : undefined}
          className="h-[34px] w-24 rounded-[10px] px-3 text-right tabular-nums"
          onChange={(event) => {
            setText(event.target.value);
            setProblem(false);
          }}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              commit();
            }
          }}
        />
        <span className="text-sm text-muted-foreground">{suffix}</span>
      </div>
      {problem && (
        <p id={problemId} role="alert" className="mt-1 text-xs text-destructive">
          {rangeProblem(range)}
        </p>
      )}
    </div>
  );
}
