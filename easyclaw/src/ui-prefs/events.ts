export type UiPrefsUpdatedEvent = {
  prefs: Record<string, unknown>;
  sourceId?: string;
};

type Listener = (event: UiPrefsUpdatedEvent) => void;

const listeners = new Set<Listener>();

export function onUiPrefsUpdated(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function emitUiPrefsUpdated(event: UiPrefsUpdatedEvent): void {
  for (const listener of listeners) {
    try {
      listener(event);
    } catch {
      // Preference persistence must not fail because an advisory listener failed.
    }
  }
}
