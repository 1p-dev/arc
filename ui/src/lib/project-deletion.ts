import type { Project } from "@/monitors/projects";

const COUNT_LABELS: Array<[keyof Project["counts"], string]> = [
  ["agent", "agents"],
  ["workspace", "workspaces"],
  ["memory", "memory spaces"],
  ["job", "jobs"],
  ["flow", "flows"],
  ["scheduled_task", "scheduled tasks"],
  ["contact_list", "contact lists"],
];

export function buildProjectDeletionPrompt({
  project,
  destination,
  chatTotal,
}: {
  project: Project;
  destination: Project;
  chatTotal: number;
}): string {
  const counts = [
    `- chats: ${chatTotal}`,
    ...COUNT_LABELS.map(
      ([key, label]) => `- ${label}: ${project.counts[key]}`,
    ),
  ].join("\n");

  return [
    "Start a logged review for deleting this Easy project. Do not delete or move anything yet.",
    "",
    `Project to review: ${project.name} (${project.id})`,
    `Proposed migration destination: ${destination.name} (${destination.id})`,
    "Current page counts:",
    counts,
    "",
    "Follow this process:",
    "1. Load the projects skill and inspect the project with project_get. Inspect all chats with project_sessions and inspect every supported entity type, including memberships in other projects.",
    "2. Produce an itemised proposal. For each chat or entity, recommend exactly one action: migrate to the proposed destination, unlink only from this project when it is shared elsewhere, or permanently delete it with the correct supported tool.",
    "3. Clearly identify irreversible actions, shared resources, system agents that cannot be changed, and anything you cannot safely delete with the available tools. Never use raw SQLite or filesystem edits.",
    "4. Ask me for explicit confirmation of the final itemised plan. Do not perform any write, including project_admin delete, until I confirm that exact plan.",
    "5. After confirmation, execute in small verifiable batches, inspect the result after each batch, delete the now-empty project last, and report a complete audit summary of what moved, unlinked, was permanently deleted, or failed.",
    "",
    "The proposed destination is a starting point, not permission to move everything. Ask concise questions where an item's correct outcome is unclear.",
  ].join("\n");
}
