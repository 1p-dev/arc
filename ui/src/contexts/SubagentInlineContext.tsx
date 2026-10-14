/* eslint-disable react-refresh/only-export-components */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

interface SubagentInlineState {
  showInline: boolean;
  setShowInline: (next: boolean) => void;
  toggle: () => void;
}

const STORAGE_KEY = "player-one.ui.subagent-inline";

const SubagentInlineContext = createContext<SubagentInlineState>({
  showInline: false,
  setShowInline: () => {},
  toggle: () => {},
});

export function SubagentInlineProvider({ children }: { children: ReactNode }) {
  const [showInline, setShowInlineState] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw === "true";
  });

  useEffect(() => {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(STORAGE_KEY, String(showInline));
  }, [showInline]);

  const setShowInline = useCallback((next: boolean) => setShowInlineState(next), []);
  const toggle = useCallback(() => setShowInlineState((prev) => !prev), []);

  const value = useMemo<SubagentInlineState>(
    () => ({ showInline, setShowInline, toggle }),
    [showInline, setShowInline, toggle],
  );

  return <SubagentInlineContext.Provider value={value}>{children}</SubagentInlineContext.Provider>;
}

export function useSubagentInline(): SubagentInlineState {
  return useContext(SubagentInlineContext);
}
