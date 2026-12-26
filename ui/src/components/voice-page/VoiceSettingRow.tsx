import { useId, type ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * One row of the Voice page's settings, on its group's one surface (`SECTION_LIST_CLASS`): its name and what it does at
 * the left, its control at the right (under them when the row is narrow), and anything that belongs to it under both.
 * A row about a service leads with the service's logo, and keeps its button beside it on a phone.
 */
export function VoiceSettingRow({
  title,
  mark,
  help,
  leading,
  control,
  children,
  under,
  name,
}: {
  title: ReactNode;
  /** A small mark beside the name, such as how a service bills. */
  mark?: ReactNode;
  help?: ReactNode;
  leading?: ReactNode;
  /** The control; given the name's id when it takes its own name from the words on screen. */
  control?: ReactNode | ((titleId: string) => ReactNode);
  children?: ReactNode;
  /** Drawn under both with a space of its own, by something that may draw nothing. */
  under?: ReactNode;
  /** Names the row in the page (`data-voice-row`). */
  name: string;
}) {
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} data-voice-row={name} className="min-w-0 px-5 py-4">
      <div className={cn("flex min-w-0 flex-wrap items-center justify-between gap-y-3", leading ? "gap-x-3" : "gap-x-6")}>
        <div className={cn("flex min-w-0 flex-1 items-center gap-3", leading ? "basis-48" : "basis-60")}>
          {leading}
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 id={titleId} className="text-sm font-medium leading-5 text-foreground">
                {title}
              </h3>
              {mark}
            </div>
            {help ? (
              <div className="mt-0.5 max-w-[30rem] text-xs leading-[18px] text-muted-foreground">{help}</div>
            ) : null}
          </div>
        </div>
        {control ? (
          <div className="flex shrink-0 items-center gap-2">
            {typeof control === "function" ? control(titleId) : control}
          </div>
        ) : null}
      </div>
      {children ? <div className="mt-3">{children}</div> : null}
      {under}
    </section>
  );
}
