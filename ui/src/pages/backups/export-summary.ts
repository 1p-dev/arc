import { SELECTION_KEY_BY_TYPE, type ExportAddition } from "@/gateway/backupContracts";

type SelectionLabel = {
  singular: string;
  plural: string;
};

const SELECTION_LABELS: Record<string, SelectionLabel> = {
  agents: { singular: "Agent", plural: "Agents" },
  skills: { singular: "Skill", plural: "Skills" },
  projectSkills: { singular: "Project Skill", plural: "Project Skills" },
  systemNotes: { singular: "System note", plural: "System notes" },
  workspaces: { singular: "Workspace", plural: "Workspaces" },
  jobs: { singular: "Job", plural: "Jobs" },
  flows: { singular: "Flow", plural: "Flows" },
  flowProviders: { singular: "Flow provider", plural: "Flow providers" },
  memorySystems: { singular: "Memory Space", plural: "Memory Spaces" },
  scheduledTasks: { singular: "Scheduled Task", plural: "Scheduled Tasks" },
  contactLists: { singular: "Contact list", plural: "Contact lists" },
  chats: { singular: "Chat", plural: "Chats" },
  projects: { singular: "Legacy project snapshot", plural: "Legacy project snapshots" },
};

function fallbackLabel(key: string): SelectionLabel {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim();
  const plural = words
    ? words.charAt(0).toUpperCase() + words.slice(1)
    : "Items";
  const singular = plural.endsWith("s") && !plural.endsWith("ss")
    ? plural.slice(0, -1)
    : plural;
  return { singular, plural };
}

/** One item's type in words ("Chat", "Memory Space"), from the same labels as the summary. */
export function entityTypeLabel(type: string): string {
  const key = (SELECTION_KEY_BY_TYPE as Record<string, string | undefined>)[type] ?? type;
  return (SELECTION_LABELS[key] ?? fallbackLabel(type)).singular;
}

export function entitySummary(selection: object): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(selection)) {
    const label = SELECTION_LABELS[key] ?? fallbackLabel(key);
    if (value === "all") {
      parts.push(`All ${label.plural}`);
    } else if (Array.isArray(value) && value.length > 0) {
      parts.push(`${value.length} ${value.length === 1 ? label.singular : label.plural}`);
    }
  }
  return parts.length > 0 ? parts.join(", ") : "(empty)";
}

/** How many additions a row names before it counts the rest. */
const ADDITIONS_NAMED = 3;

/**
 * What a chosen-items export carries beyond what was ticked, for its row:
 * "Also holds the Testing Workspace (empty), the home of Testing.", or null
 * when nothing was added. A project's home travels with anything from that
 * project, as its record only unless it was ticked, so a restore can recreate
 * the project.
 */
export function additionsSummary(added: readonly ExportAddition[] | undefined): string | null {
  if (!added || added.length === 0) {
    return null;
  }
  const named = added.slice(0, ADDITIONS_NAMED).map((item) =>
    item.why === "projectHome"
      ? `the ${item.name} (empty), the home of ${item.projectName ?? "its project"}`
      : `${item.name} (${entityTypeLabel(item.type)}), which a chosen item uses`,
  );
  const more = added.length - named.length;
  return `Also holds ${named.join("; ")}${more > 0 ? `; and ${more} more` : ""}.`;
}
