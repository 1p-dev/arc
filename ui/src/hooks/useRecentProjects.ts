import { useMemo, useSyncExternalStore } from "react";

export const RECENT_PROJECTS_STORAGE_KEY = "aa:recentProjectUsage";

export type RecentProjectUsage = Record<string, number>;

const listeners = new Set<() => void>();

function readStoredValue(): string {
  if (typeof window === "undefined") return "{}";
  try {
    return window.localStorage.getItem(RECENT_PROJECTS_STORAGE_KEY) ?? "{}";
  } catch {
    return "{}";
  }
}

function parseRecentProjectUsage(value: string): RecentProjectUsage {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, number] =>
          typeof entry[1] === "number" && Number.isFinite(entry[1]),
      ),
    );
  } catch {
    return {};
  }
}

function notifyListeners(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === RECENT_PROJECTS_STORAGE_KEY) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function recordProjectUsage(
  projectId: string,
  usedAt = Date.now(),
): void {
  if (!projectId || typeof window === "undefined") return;
  const next = {
    ...parseRecentProjectUsage(readStoredValue()),
    [projectId]: usedAt,
  };
  try {
    window.localStorage.setItem(
      RECENT_PROJECTS_STORAGE_KEY,
      JSON.stringify(next),
    );
  } catch {
    return;
  }
  notifyListeners();
}

export function useRecentProjects(): RecentProjectUsage {
  const storedValue = useSyncExternalStore(
    subscribe,
    readStoredValue,
    () => "{}",
  );
  return useMemo(() => parseRecentProjectUsage(storedValue), [storedValue]);
}
