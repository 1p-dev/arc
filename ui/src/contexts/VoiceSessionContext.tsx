/* eslint-disable react-refresh/only-export-components */
/**
 * Global voice session singleton.
 *
 * Ensures only one voice session is active across the entire site at any time.
 * When a new session starts, the previous one is ended first via its cleanup callback.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from "react";

type Listener = () => void;

/** Tiny store so consumers only re-render when activeOwner actually changes. */
function createVoiceStore() {
  let activeOwner: string | null = null;
  const listeners = new Set<Listener>();
  const cleanups = new Map<string, () => void>();

  function subscribe(listener: Listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function getActiveOwner() {
    return activeOwner;
  }

  function startVoice(ownerId: string) {
    if (activeOwner === ownerId) return;
    // Force-end the previous owner.
    if (activeOwner) {
      const cleanup = cleanups.get(activeOwner);
      if (cleanup) queueMicrotask(cleanup);
    }
    activeOwner = ownerId;
    listeners.forEach((l) => l());
  }

  function endVoice(ownerId: string) {
    if (activeOwner !== ownerId) return;
    activeOwner = null;
    listeners.forEach((l) => l());
  }

  function registerCleanup(ownerId: string, cleanup: () => void) {
    cleanups.set(ownerId, cleanup);
  }

  function unregisterCleanup(ownerId: string) {
    cleanups.delete(ownerId);
  }

  return { subscribe, getActiveOwner, startVoice, endVoice, registerCleanup, unregisterCleanup };
}

type VoiceStore = ReturnType<typeof createVoiceStore>;

const VoiceSessionContext = createContext<VoiceStore | null>(null);

function useVoiceStore(): VoiceStore {
  const store = useContext(VoiceSessionContext);
  if (!store) throw new Error("Voice session hooks require VoiceSessionProvider");
  return store;
}

export function VoiceSessionProvider({ children }: { children: ReactNode }) {
  // Stable store instance for the lifetime of the provider.
  const store = useMemo(() => createVoiceStore(), []);

  return (
    <VoiceSessionContext.Provider value={store}>
      {children}
    </VoiceSessionContext.Provider>
  );
}

/**
 * Hook for components that host a voice session.
 *
 * Returns voiceMode, onVoiceCall, and onVoiceEnd scoped to the given ownerId.
 * All returned references are stable (never change), so they are safe to pass
 * as props or effect dependencies without causing cascading re-renders.
 */
export function useGlobalVoiceSession(ownerId: string, onForceEnd?: () => void) {
  const store = useVoiceStore();

  // Keep cleanup ref fresh without re-renders.
  const forceEndRef = useRef(onForceEnd);
  forceEndRef.current = onForceEnd;

  // Register / unregister cleanup.
  useEffect(() => {
    store.registerCleanup(ownerId, () => forceEndRef.current?.());
    return () => store.unregisterCleanup(ownerId);
  }, [store, ownerId]);

  // Subscribe to activeOwner changes -- only re-renders when it actually changes.
  const activeOwner = useSyncExternalStore(store.subscribe, store.getActiveOwner);
  const voiceMode = activeOwner === ownerId;

  // Stable callbacks (store and ownerId never change for a given component instance).
  const onVoiceCall = useCallback(() => store.startVoice(ownerId), [store, ownerId]);
  const onVoiceEnd = useCallback(() => store.endVoice(ownerId), [store, ownerId]);

  return { voiceMode, onVoiceCall, onVoiceEnd };
}

export function useAnyVoiceSessionActive(): boolean {
  const store = useVoiceStore();
  return useSyncExternalStore(store.subscribe, store.getActiveOwner) !== null;
}
