import { useSyncExternalStore } from "react";
import { noteExplicitProjectChoice } from "@/lib/chat-project-adoption";

export const SIDEBAR_PROJECT_SCOPE_STORAGE_KEY = "aa:sidebarProjectScope";

export type SidebarProjectScopeMode = "all" | "project";

const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) listener();
}

export function subscribeSidebarProjectScope(listener: () => void): () => void {
  listeners.add(listener);
  if (typeof window !== "undefined") {
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === SIDEBAR_PROJECT_SCOPE_STORAGE_KEY) {
        listener();
      }
    };
    window.addEventListener("storage", onStorage);
    return () => {
      listeners.delete(listener);
      window.removeEventListener("storage", onStorage);
    };
  }
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Whether the sidebar chat list spans all projects (`"all"`, the default) or
 * narrows to the currently selected project (`"project"`).
 *
 * Kept separate from app-wide `ProjectContext` so `/` new chats, route guards,
 * and create/write surfaces keep their concrete project semantics while the
 * sidebar defaults to the operator's latest chats across all projects and all
 * agents until the operator explicitly selects a project in `ProjectSelector`.
 */
export function readSidebarProjectScope(): SidebarProjectScopeMode {
  try {
    return localStorage.getItem(SIDEBAR_PROJECT_SCOPE_STORAGE_KEY) === "project"
      ? "project"
      : "all";
  } catch {
    return "all";
  }
}

export function writeSidebarProjectScope(mode: SidebarProjectScopeMode): void {
  noteExplicitProjectChoice();
  try {
    localStorage.setItem(SIDEBAR_PROJECT_SCOPE_STORAGE_KEY, mode);
  } catch {
    // Storage can be unavailable in private/restricted browser contexts.
  }
  notifyListeners();
}

export function useSidebarProjectScope(): SidebarProjectScopeMode {
  return useSyncExternalStore(
    subscribeSidebarProjectScope,
    readSidebarProjectScope,
    () => "all",
  );
}

export function resolveSidebarAllProjects(options: {
  projectsEnabled: boolean;
  contextAllProjects: boolean;
  sidebarScopeMode: SidebarProjectScopeMode;
  isSidekick?: boolean;
}): boolean {
  if (!options.projectsEnabled) return true;
  if (options.contextAllProjects) return true;
  if (options.isSidekick) return false;
  return options.sidebarScopeMode === "all";
}
