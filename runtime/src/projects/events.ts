import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { ProjectsChangedEvent } from "./types.js";
export type { ProjectsChangedEvent } from "./types.js";

type Listener = (event: ProjectsChangedEvent) => void;
const LISTENERS_KEY = Symbol.for("player-one.projects.changedListeners");
const listeners = resolveGlobalSingleton(LISTENERS_KEY, () => new Set<Listener>());

export function onProjectsChanged(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function emitProjectsChanged(event: ProjectsChangedEvent): void {
  for (const listener of listeners) {
    try {
      listener(event);
    } catch {
      // Project persistence must not fail because an advisory listener failed.
    }
  }
}
