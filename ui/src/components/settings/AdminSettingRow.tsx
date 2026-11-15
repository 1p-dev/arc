import { useId, type ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * One row of an Admin page's settings group, on the group's one surface (`SECTION_LIST_CLASS` draws it and the
 * hairlines between rows): the row's name and what it does at the left, its value or control at the right, under
 * them when the row is narrow, and anything that belongs to it under both. The same anatomy as Chat settings' rows
 * (`ChatWideSettingRow`), one heading level up because an Admin page's sections are h2.
 *
 * `control` is given the name's id, so a switch or a box is named by the words on screen (`aria-labelledby`).
 */
export function AdminSettingRow({
  title,
  help,
  control,
  children,
  className,
  controlClassName,
  ...rest
}: {
  title: ReactNode;
  help?: ReactNode;
  control?: (titleId: string) => ReactNode;
  children?: ReactNode;
  className?: string;
  /** For a control that should take the whole row when it wraps under the name (a text box on a phone). */
  controlClassName?: string;
  [data: `data-${string}`]: string | boolean | undefined;
}) {
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className={cn("min-w-0 px-4 py-4 sm:px-5", className)} {...rest}>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="min-w-0 flex-1 basis-60">
          <h3 id={titleId} className="text-sm font-medium leading-5 text-foreground">
            {title}
          </h3>
          {help ? <p className="mt-0.5 max-w-[34rem] text-xs leading-[18px] text-muted-foreground">{help}</p> : null}
        </div>
        {control ? (
          <div data-admin-setting-control className={cn("flex min-w-0 max-w-full shrink-0 items-center gap-2", controlClassName)}>
            {control(titleId)}
          </div>
        ) : null}
      </div>
      {children ? <div className="mt-3">{children}</div> : null}
    </section>
  );
}

/**
 * An Admin page's action button, one size for every one of them so a row of them shares a height and a baseline
 * (ui-design): the toolbar's h-8 and text-xs from 640px, and a 44px press on a phone.
 */
export const ADMIN_ACTION_BUTTON_CLASS = "h-11 gap-1.5 px-3 text-xs sm:h-8";

/**
 * A row's switch keeps its 24px look and takes a 44px press: a layer round it drawn by the switch's own `::after`,
 * so the press lands on the switch itself (ui-responsive, touch targets). 12px, not 10, because the layer is placed
 * from inside the switch's 2px border.
 */
export const SWITCH_REACH_CLASS = "relative after:absolute after:-inset-[12px] after:content-['']";
