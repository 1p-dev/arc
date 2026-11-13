import { useId, type ReactNode } from "react";
import { Button } from "@/components/ui/button";

/**
 * One setting of the compaction tab: its name and what it does, the control, the
 * default, and a way back to the default while the chat has a value of its own.
 * A setting is a plain block between hairlines (no box around it), with the
 * figure it comes to and any note under the control.
 */
export function SettingRow({
  title,
  help,
  control,
  defaultText,
  isSet,
  locked,
  onReset,
  children,
}: {
  title: string;
  help: string;
  control: ReactNode;
  /** What the default is, as the words after "Default:". */
  defaultText: string;
  /** The chat has a value of its own, so there is something to go back from. */
  isSet: boolean;
  locked: boolean;
  onReset: () => void;
  /** The figures and notes under the control. */
  children?: ReactNode;
}) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="min-w-0 py-4 first:pt-0 last:pb-0">
      <div className="flex min-w-0 items-start justify-between gap-3">
        <div className="min-w-0">
          <h4 id={headingId} className="text-sm font-medium text-foreground">
            {title}
          </h4>
          <p className="text-xs leading-4 text-muted-foreground">{help}</p>
        </div>
        {isSet && !locked ? (
          <Button type="button" variant="ghost" className="h-8 shrink-0 px-3 text-xs" onClick={onReset}>
            Use default
          </Button>
        ) : null}
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-3">{control}</div>
      <div className="mt-2 space-y-1.5 text-xs leading-4">
        <p className="text-muted-foreground">
          Default: <span className="text-foreground">{defaultText}</span>
          {isSet ? "" : ". This chat uses it."}
        </p>
        {children}
      </div>
    </section>
  );
}
