import type { Project } from "@/monitors/projects";

export function buildProjectDeletionPrompt({
  project,
  destination,
}: {
  project: Project;
  destination: Project;
}): string {
  return [
    `Load the delete-project skill and use it to review deletion of ${project.name} (${project.id}).`,
    `Proposed migration destination: ${destination.name} (${destination.id})`,
  ].join("\n");
}
