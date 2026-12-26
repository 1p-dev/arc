import { useId, type ReactNode } from "react";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";

/** A group of the Voice page's settings: its heading, a line about it, and its rows on one surface. */
export function VoiceGroup({
  title,
  description,
  children,
}: {
  title: string;
  description?: ReactNode;
  children: ReactNode;
}) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="space-y-3">
      <div className="space-y-0.5">
        <h2 id={headingId} className="text-base font-semibold text-foreground">
          {title}
        </h2>
        {description ? <p className="max-w-2xl text-sm text-muted-foreground">{description}</p> : null}
      </div>
      <div className={SECTION_LIST_CLASS}>{children}</div>
    </section>
  );
}
