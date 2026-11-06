/** Lists the levels a project gets knowledge from: "Europe and Northwind Holding". */
const NAMES = new Intl.ListFormat("en-GB", { type: "conjunction" });

/**
 * The line under the field: what a parent gives this project. Plain about what
 * it is, knowledge passed down, and never a promise of privacy or separation
 * (private-repo/1p/plans/projects/sections/07-project-parents.md, U1).
 */
export function projectParentHint(input: {
  projectName: string;
  /** The chosen parent and its ancestors, nearest first. */
  lineage: readonly string[];
  hasChildren: boolean;
}): string {
  const subject = input.projectName.trim() || "The new project";
  const gets =
    input.lineage.length === 0
      ? `${subject} gets the knowledge its parent passes on.`
      : `${subject} gets the knowledge ${NAMES.format(input.lineage)} ${input.lineage.length === 1 ? "passes" : "pass"} on.`;
  return `Optional. ${gets}${input.hasChildren ? " Its sub-projects move with it." : ""}`;
}
