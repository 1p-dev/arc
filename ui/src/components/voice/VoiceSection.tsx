import { useId, type ReactNode } from "react";

import { SECTION_LIST_CLASS, SectionHeader, SubsectionHeader } from "@/components/SectionHeader";
import { cn } from "@/lib/utils";

/**
 * One section of the voice harness, straight on the page frame: the shared
 * section header (an h2, a count where it is a list, one line), then its
 * content. It draws no surface of its own, so nothing is a box inside a box
 * (operator, 2026-11-11: "voice test is all boxes").
 */
export function VoiceSection({
  title,
  description,
  count,
  testId,
  className,
  children,
}: {
  title: string;
  description: ReactNode;
  /** A list's count (`SectionCount`); left out where a count says nothing. */
  count?: ReactNode;
  testId: string;
  className?: string;
  children: ReactNode;
}) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} data-testid={testId} className={cn("space-y-4", className)}>
      <SectionHeader headingId={headingId} title={title} count={count} description={description} />
      {children}
    </section>
  );
}

/** A group inside a section: an h3 with its note and one line, then its rows. */
export function VoiceGroup({
  title,
  note,
  description,
  children,
}: {
  title: string;
  note?: ReactNode;
  description?: ReactNode;
  children: ReactNode;
}) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} data-voice-group className="space-y-3">
      <SubsectionHeader headingId={headingId} title={title} note={note} description={description} />
      {children}
    </section>
  );
}

export type VoiceReadoutRow = {
  label: string;
  value: ReactNode;
  /** An id or a key: monospaced and cut short, with the whole value on hover. */
  mono?: boolean;
};

/** Label and value rows on one surface, a hairline between them. */
export function VoiceReadout({ rows }: { rows: readonly VoiceReadoutRow[] }) {
  return (
    <dl className={SECTION_LIST_CLASS}>
      {rows.map((row) => (
        <div key={row.label} className="flex items-center justify-between gap-4 px-4 py-2.5 text-sm">
          <dt className="shrink-0 text-muted-foreground">{row.label}</dt>
          <dd
            title={row.mono && typeof row.value === "string" ? row.value : undefined}
            className={cn(
              "min-w-0 font-medium text-foreground",
              row.mono && "truncate font-mono text-xs",
            )}
          >
            {row.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}
