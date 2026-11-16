import { SectionCount, SectionHeader } from "@/components/SectionHeader";

/**
 * The head of a Projects tab, in the page's own section style: what the tab
 * is, how many projects are ticked out of how many there are, and one line of
 * explanation. It is the shared `SectionHeader`, which every section with a
 * table or list on the agent page now wears.
 */
export function EntityProjectsHeader({
  headingId,
  title,
  description,
  count,
}: {
  headingId: string;
  title: string;
  description: string;
  /** Left out where a count says nothing: a thing with exactly one project, or one that follows its owner. */
  count?: { assigned: number | null; total: number };
}) {
  return (
    <SectionHeader
      testId="entity-projects-header"
      headingId={headingId}
      title={title}
      description={description}
      count={
        count
          ? count.assigned === null
            ? "Loading assignments"
            : <SectionCount value={count.assigned} total={count.total} label="assigned" />
          : undefined
      }
    />
  );
}
