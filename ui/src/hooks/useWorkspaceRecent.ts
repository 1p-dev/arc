import { useCallback, useState } from "react";

const LS_LAST_SELECTED = "oc:workspaces:last-selected";
const LS_RECENT = "oc:workspaces:recent";
const MAX_RECENT = 20;

function readLastSelected(): string | null {
  try {
    return localStorage.getItem(LS_LAST_SELECTED);
  } catch {
    return null;
  }
}

function writeLastSelected(id: string): void {
  try {
    localStorage.setItem(LS_LAST_SELECTED, id);
  } catch {
    // Storage full or unavailable.
  }
}

function clearLastSelected(): void {
  try {
    localStorage.removeItem(LS_LAST_SELECTED);
  } catch {
    // Ignore.
  }
}

function readRecentList(): string[] {
  try {
    const raw = localStorage.getItem(LS_RECENT);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.filter((x) => typeof x === "string");
    }
  } catch {
    // Corrupt data or unavailable.
  }
  return [];
}

function writeRecentList(ids: string[]): void {
  try {
    localStorage.setItem(LS_RECENT, JSON.stringify(ids.slice(0, MAX_RECENT)));
  } catch {
    // Storage full or unavailable.
  }
}

export function useWorkspaceRecent() {
  const [lastSelected, setLastSelected] = useState<string | null>(() => readLastSelected());
  const [recentIds, setRecentIds] = useState<string[]>(() => readRecentList());

  // Remember which workspace was last active (for restoring on return)
  const setActive = useCallback((id: string) => {
    writeLastSelected(id);
    setLastSelected(id);
    // Ensure the id is in the recent list (appended if new, position unchanged if existing)
    setRecentIds((prev) => {
      if (prev.includes(id)) return prev;
      const next = [...prev, id].slice(0, MAX_RECENT);
      writeRecentList(next);
      return next;
    });
  }, []);

  // Promote a workspace to the front of the recent list (used when selecting from overflow)
  const promote = useCallback((id: string) => {
    writeLastSelected(id);
    setLastSelected(id);
    setRecentIds((prev) => {
      const next = [id, ...prev.filter((x) => x !== id)].slice(0, MAX_RECENT);
      writeRecentList(next);
      return next;
    });
  }, []);

  const removeFromRecent = useCallback((id: string) => {
    setRecentIds((prev) => {
      const next = prev.filter((x) => x !== id);
      writeRecentList(next);
      return next;
    });
    setLastSelected((prev) => {
      if (prev === id) {
        clearLastSelected();
        return null;
      }
      return prev;
    });
  }, []);

  return { lastSelected, recentIds, setActive, promote, removeFromRecent };
}
