import { useMemo } from "react";

import { useProjectOptional } from "@/contexts/ProjectContext";
import { projectDescendants } from "@/lib/project-tree";

const NAMES = new Intl.ListFormat("en-GB", { type: "conjunction" });

/**
 * Under the pass-on switch: who gets the item, and that any project can still
 * connect it directly. "Europe, Beta GmbH and Acme Ltd get it automatically."
 */
export function passOnHelp(receivers: readonly string[]): string {
  const who =
    receivers.length === 0
      ? "Sub-projects get"
      : `${NAMES.format(receivers)} ${receivers.length === 1 ? "gets" : "get"}`;
  return `${who} it automatically. Any project can still connect it directly.`;
}

/**
 * The names of every project below this one, nearest level first: the
 * projects that get what it passes on. Empty outside the project provider,
 * where the switch's line falls back to "Sub-projects".
 */
export function usePassOnReceivers(projectId: string): string[] {
  const projects = useProjectOptional()?.projects;
  return useMemo(
    () => (projects ? projectDescendants(projects, projectId).map((project) => project.name) : []),
    [projectId, projects],
  );
}
