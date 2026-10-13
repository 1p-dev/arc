import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { useGateway } from "@/gateway/hooks";
import { applyLocally, loadPanels, panelsLoaded, readPanels, subscribePanels, watchPanels } from "./panels-store";
import { EMPTY_PANELS, type PanelsState, type PanelTab, type PanelTabView } from "./types";

export type PanelOpenInput = { kind: PanelTab["kind"]; title: string; source: PanelTab["source"] };

export type PanelsApi = {
  state: PanelsState;
  /** The runtime has answered once (or failed to): the tabs shown are the chat's, not the empty start. */
  loaded: boolean;
  activeTab: PanelTab | null;
  /** The person opens something (a transcript link, the chat's Preview button). */
  open: (input: PanelOpenInput) => Promise<{ ok: boolean; message?: string; code?: string }>;
  focus: (tabId: string) => void;
  close: (tabId: string) => void;
  saveView: (tabId: string, view: PanelTabView) => void;
};

const noopApi: PanelsApi = {
  state: EMPTY_PANELS,
  loaded: true,
  activeTab: null,
  open: async () => ({ ok: false, message: "No chat yet." }),
  focus: () => undefined,
  close: () => undefined,
  saveView: () => undefined,
};

/**
 * A chat's tabs and the person's actions on them (planning/panels). Reads
 * through `panels-store.ts`; changes go to the runtime, which tells the agent
 * silently. No session key (a new chat before its first message) means no
 * tabs and actions that do nothing.
 */
export function usePanels(sessionKey: string | undefined | null): PanelsApi {
  const gateway = useGateway();
  const key = sessionKey ?? "";
  const subscribe = useCallback((listener: () => void) => (key ? subscribePanels(key, listener) : () => undefined), [key]);
  const getSnapshot = useCallback(() => (key ? readPanels(key) : EMPTY_PANELS), [key]);
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    if (!key || !gateway) return;
    watchPanels(gateway);
    void loadPanels(gateway, key);
  }, [gateway, key]);

  const open = useCallback(
    async (input: PanelOpenInput) => {
      if (!key || !gateway) return { ok: false, message: "No chat yet." };
      try {
        const res = await gateway.request("panels.open", { sessionKey: key, kind: input.kind, title: input.title, source: input.source });
        const answer = res.payload as { ok?: boolean; message?: string; code?: string } | undefined;
        if (res.ok && answer?.ok) {
          void loadPanels(gateway, key);
          return { ok: true };
        }
        return { ok: false, message: answer?.message ?? "The tab could not be opened.", ...(answer?.code ? { code: answer.code } : {}) };
      } catch {
        return { ok: false, message: "The tab could not be opened." };
      }
    },
    [gateway, key],
  );

  const focus = useCallback(
    (tabId: string) => {
      if (!key || !gateway) return;
      applyLocally(key, (s) => ({ ...s, activeTabId: tabId }));
      void gateway.request("panels.focus", { sessionKey: key, tabId }).catch(() => undefined);
    },
    [gateway, key],
  );

  const close = useCallback(
    (tabId: string) => {
      if (!key || !gateway) return;
      applyLocally(key, (s) => {
        const index = s.tabs.findIndex((t) => t.id === tabId);
        const tabs = s.tabs.filter((t) => t.id !== tabId);
        // The same neighbour the runtime picks (runtime/src/panels/state.ts closePanelTab).
        const activeTabId = s.activeTabId === tabId ? (tabs[Math.max(0, index - 1)]?.id ?? null) : s.activeTabId;
        return { ...s, tabs, activeTabId };
      });
      void gateway.request("panels.close", { sessionKey: key, tabId }).catch(() => undefined);
    },
    [gateway, key],
  );

  const saveView = useCallback(
    (tabId: string, view: PanelTabView) => {
      if (!key || !gateway) return;
      void gateway.request("panels.saveView", { sessionKey: key, tabId, view }).catch(() => undefined);
    },
    [gateway, key],
  );

  const activeTab = useMemo(() => state.tabs.find((t) => t.id === state.activeTabId) ?? null, [state]);
  // Read with the state: the first answer always publishes a new state object, so this re-renders with it.
  const loaded = key ? panelsLoaded(key) : true;

  return useMemo(
    () => (key ? { state, loaded, activeTab, open, focus, close, saveView } : noopApi),
    [key, state, loaded, activeTab, open, focus, close, saveView],
  );
}
