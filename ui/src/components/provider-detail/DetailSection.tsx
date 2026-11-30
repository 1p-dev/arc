import { useId, type ReactNode } from "react";
import { Check } from "lucide-react";
import { SECTION_LIST_CLASS, SubsectionHeader } from "@/components/SectionHeader";
import { cn } from "@/lib/utils";
import type { Fact } from "./account-facts";

/**
 * One section of the provider detail modal: the house's subsection heading
 * over its content, which is one surface card (ui-surfaces: depth from the
 * surface tier, a list of rows is one card with low-contrast dividers, never a
 * bordered box per section or per row).
 */
export function DetailSection({
  title,
  description,
  action,
  children,
}: {
  title: ReactNode;
  /** The one quiet line under the heading. Every section has one, so the columns' cards line up. */
  description: ReactNode;
  /** A 32px round button at the right end of the heading's line (Usage's refresh). */
  action?: ReactNode;
  children: ReactNode;
}) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="space-y-3">
      {/* The action stands over the heading's line rather than in it, so it adds no height: the
          sections in the two columns keep the same heading block and their cards start level. */}
      <div className={cn("relative", action && "pr-10")}>
        <SubsectionHeader headingId={headingId} title={title} description={description} />
        {/* Inside the heading's wrapper: as a sibling it would take the section's space-y margin and sit low. */}
        {action ? <div className="absolute -top-1 right-0">{action}</div> : null}
      </div>
      {children}
    </section>
  );
}

/** The card a section's rows sit on: the settings group's surface, dividers between rows. */
export const DETAIL_CARD = SECTION_LIST_CLASS;

/** One fact as a row: the label at the left, the value at the right, wrapping rather than overflowing. */
export function FactRow({ fact }: { fact: Fact }) {
  return (
    <div className="flex items-baseline justify-between gap-4 px-4 py-2">
      <dt className="shrink-0 text-sm text-muted-foreground">{fact.label}</dt>
      <dd
        className={cn(
          "min-w-0 text-right text-foreground [overflow-wrap:anywhere]",
          fact.mono && !fact.action ? "font-mono text-xs" : "text-sm",
        )}
      >
        {fact.action && fact.mono ? (
          /* The value alone wears the mono face: the button after it keeps the page's own. */
          <span className="font-mono text-xs">{fact.value}</span>
        ) : fact.verified ? (
          <span className="inline-flex items-center gap-1">
            {fact.value}
            <Check aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[hsl(var(--status-done))]" />
            <span className="sr-only">(verified)</span>
          </span>
        ) : (
          fact.value
        )}
        {fact.action ? (
          <button
            type="button"
            onClick={fact.action.onClick}
            aria-label={fact.action.ariaLabel ?? fact.action.label}
            className="ml-2 inline-flex h-7 items-center rounded-full bg-muted px-3 align-middle text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
          >
            {fact.action.label}
          </button>
        ) : null}
      </dd>
    </div>
  );
}

/** A titled list of facts: the Account, Organisation, Credential and other cards. */
export function FactSection({ title, description, facts }: { title: string; description: string; facts: Fact[] }) {
  return (
    <DetailSection title={title} description={description}>
      <dl className={DETAIL_CARD}>
        {facts.map((fact) => (
          <FactRow key={fact.label} fact={fact} />
        ))}
      </dl>
    </DetailSection>
  );
}
