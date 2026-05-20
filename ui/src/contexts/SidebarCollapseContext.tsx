/* eslint-disable react-refresh/only-export-components */
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";

interface SidebarCollapseContextValue {
  /** When true, the sidebar is fully hidden. */
  overrideHidden: boolean;
  /** When true, a preview is active and the header toggle button should show. */
  previewActive: boolean;
  requestHide: () => void;
  requestShow: () => void;
  setPreviewActive: (active: boolean) => void;
  toggleHidden: () => void;
}

const SidebarCollapseContext = createContext<SidebarCollapseContextValue>({
  overrideHidden: false,
  previewActive: false,
  requestHide: () => {},
  requestShow: () => {},
  setPreviewActive: () => {},
  toggleHidden: () => {},
});

export function SidebarCollapseProvider({ children }: { children: ReactNode }) {
  const [overrideHidden, setOverrideHidden] = useState(false);
  const [previewActive, setPreviewActive] = useState(false);
  const requestHide = useCallback(() => setOverrideHidden(true), []);
  const requestShow = useCallback(() => setOverrideHidden(false), []);
  const toggleHidden = useCallback(() => setOverrideHidden((h) => !h), []);

  const value = useMemo(
    () => ({ overrideHidden, previewActive, requestHide, requestShow, setPreviewActive, toggleHidden }),
    [overrideHidden, previewActive, requestHide, requestShow, toggleHidden],
  );

  return (
    <SidebarCollapseContext.Provider value={value}>
      {children}
    </SidebarCollapseContext.Provider>
  );
}

export function useSidebarCollapse(): SidebarCollapseContextValue {
  return useContext(SidebarCollapseContext);
}