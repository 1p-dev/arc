import { useId, type ReactNode } from "react";
import { Button } from "@/components/ui/button";

/**
 * One setting of the compaction tab, a row of the settings' one surface (`CompactionSettings` draws the surface and
 * the hairlines between rows). Every row has the same anatomy, so the three line up:
 *
 * 1. its name and what it does, with "Use default" at the right while the chat has a value of its own;
 * 2. the control, at the row's left edge (choices and boxes are one height, 34px);
 * 3. what the value comes to and any note (the figures and notes under it, `children`), then the default.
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
    <section aria-labelledby={headingId} data-setting-row className="min-w-0 px-5 py-4">
      <div className="flex min-w-0 items-start justify-between gap-4">
        <div className="min-w-0">
          <h4 id={headingId} className="text-sm font-medium leading-5 text-foreground">
            {title}
          </h4>
          <p className="mt-0.5 max-w-[36rem] text-xs leading-[18px] text-muted-foreground">{help}</p>
        </div>
        {isSet && !locked ? (
          // Centred on the name's line; the row's one button.
          <Button type="button" variant="ghost" className="-mt-1.5 h-8 shrink-0 px-3 text-xs" onClick={onReset}>
            Use default
          </Button>
        ) : null}
      </div>
      <div data-setting-control className="mt-3 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        {control}
      </div>
      <div data-setting-meta className="mt-3 space-y-1.5 text-xs leading-[18px]">
        {children}
        <p className="text-muted-foreground">
          Default: <span className="text-foreground">{defaultText}</span>
          {isSet ? "" : ". This chat uses it."}
        </p>
      </div>
    </section>
  );
}
