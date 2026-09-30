// The Backups page's places. Two tabs, Backup at the bare path and Restore at
// /restore, and the sections behind the "..." menu at their slugs. Import
// chosen items is a mode of Restore (/restore/chosen); the old Import tab's
// paths redirect to Restore (lib/legacy-routes.ts).

export type BackupsTab = "backup" | "restore";

export type BackupsSection =
  | "projects"
  | "agents"
  | "skills"
  | "flowsJobs"
  | "workspaces"
  | "memorySpaces"
  | "scheduledTasks"
  | "contacts"
  | "chats"
  | "audit";

export type BackupsRoute = BackupsTab | BackupsSection;

export const BACKUPS_BASE_PATH = "/admin/backups";

/** Import chosen items: the merge review, inside Restore. */
export const CHOSEN_ITEMS_SEGMENT = "chosen";
export const CHOSEN_ITEMS_PATH = `${BACKUPS_BASE_PATH}/restore/${CHOSEN_ITEMS_SEGMENT}`;

export const BACKUPS_TABS: readonly BackupsTab[] = ["backup", "restore"];

export const BACKUPS_SECTIONS: readonly BackupsSection[] = [
  "projects",
  "agents",
  "skills",
  "flowsJobs",
  "workspaces",
  "memorySpaces",
  "scheduledTasks",
  "contacts",
  "chats",
  "audit",
];

export const BACKUPS_ROUTES: readonly BackupsRoute[] = [...BACKUPS_TABS, ...BACKUPS_SECTIONS];

/** camelCase keys would make ugly URLs; the slug is the URL segment. */
export const BACKUPS_ROUTE_SLUGS: Partial<Record<BackupsRoute, string>> = {
  flowsJobs: "flows-jobs",
  memorySpaces: "memory-spaces",
  scheduledTasks: "scheduled-tasks",
};

export const BACKUPS_ROUTE_LABELS: Record<BackupsRoute, string> = {
  backup: "Backup",
  restore: "Restore",
  projects: "Projects",
  agents: "Agents",
  skills: "Skills",
  flowsJobs: "Flows and Jobs",
  workspaces: "Workspaces",
  memorySpaces: "Memory Spaces",
  scheduledTasks: "Scheduled Tasks",
  contacts: "Contacts",
  chats: "Chats",
  audit: "Audit log",
};

/** One line per place, saying what it holds. */
export const BACKUPS_ROUTE_DESCRIPTIONS: Record<BackupsRoute, string> = {
  backup: "One backup of everything on this instance, to move to another Easy or to download and keep.",
  restore: "Bring a backup in: pull it from another Easy by code, or drop the files you downloaded.",
  projects: "A whole project in one file: its agents, files, automations and settings, ready to move somewhere else or keep as a copy.",
  agents: "Your agents, with the training and settings that make them behave the way they do.",
  skills: "The skills installed here, so another installation can have the same ones.",
  flowsJobs: "Your flows and the jobs built from them.",
  workspaces: "The files your agents work in.",
  memorySpaces: "What your agents remember, and the settings that shape how they file it.",
  scheduledTasks: "Work that runs on a timetable, with its schedule intact.",
  contacts: "Your address book: people, their channels and the lists they belong to.",
  chats: "Your conversations, with the files uploaded into them. A chat brought in here keeps its title, its project and everything that was said.",
  audit: "What has been backed up, restored, moved or deleted here, and when.",
};

export const CHOSEN_ITEMS_LABEL = "Import chosen items";
export const CHOSEN_ITEMS_DESCRIPTION =
  "Bring chosen items from a backup into this instance as it is. You see exactly what it will add or change before anything is written.";

export function isBackupsSection(route: BackupsRoute): route is BackupsSection {
  return (BACKUPS_SECTIONS as readonly string[]).includes(route);
}
