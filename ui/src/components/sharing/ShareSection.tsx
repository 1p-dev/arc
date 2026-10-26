import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * The Share dialog's section heading: the house dialogs' small muted capitals
 * (the voice options' "Pause before sending", the provider details' groups).
 */
export const SHARE_HEADING_CLASS = "text-[10px] font-semibold uppercase tracking-wider text-muted-foreground";

/**
 * One section of a share in the dialog (Files, Link, Members, Settings): a
 * heading over its rows, no box around it. Sections sit in a `divide-y` list,
 * so the hairline between them is the only edge (ui-surfaces: no bordered
 * containers).
 */
export function ShareSection({
  title,
  children,
  className,
  ...rest
}: { title: ReactNode; children: ReactNode; className?: string } & Omit<HTMLAttributes<HTMLElement>, "title">) {
  return (
    <section {...rest} className={cn("min-w-0 space-y-2 py-4 first:pt-0 last:pb-0", className)}>
      <h4 className={SHARE_HEADING_CLASS}>{title}</h4>
      {children}
    </section>
  );
}

/**
 * A settings row: the title and its one-line explanation on the left, the
 * control on the right (the voice options' row, with a switch).
 */
export function ShareSettingRow({
  title,
  description,
  control,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  control: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex min-w-0 items-center gap-3 py-2", className)}>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-foreground">{title}</p>
        {description ? <p className="text-xs leading-4 text-muted-foreground">{description}</p> : null}
      </div>
      <div className="flex shrink-0 items-center gap-2">{control}</div>
    </div>
  );
}

/** A failure the runtime answered, in words (`shareRefusalSentence`). */
export function ShareFailure({ sentence }: { sentence: string | null | undefined }) {
  return sentence ? (
    <p role="alert" className="text-xs text-destructive">
      {sentence}
    </p>
  ) : null;
}

/** The dialog's compact buttons (h-8, 12px text), the house's toolbar size. */
export const SHARE_SMALL_BUTTON = "h-8 px-3 text-xs";
