/* eslint-disable react-refresh/only-export-components */
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";

interface SidebarCollapseContextValue {
  /** When true, the sidebar is fully hidden. */
  overrideHidden: boolean;
  /** When true, a preview is active and the header toggle button should show. */
  previewActive: boolean;
  /** The operator's persisted expanded sidebar width, shared with the header. */
  sidebarWidth: number;
  setSidebarWidth: (width: number) => void;
  requestHide: () => void;
  requestShow: () => void;
  setPreviewActive: (active: boolean) => void;
  toggleHidden: () => void;
}

export const SIDEBAR_WIDTH_STORAGE_KEY = "aa:sidebarWidth";
export const SIDEBAR_DEFAULT_WIDTH = 260;
export const SIDEBAR_MIN_WIDTH = 220;
export const SIDEBAR_MAX_WIDTH = 340;

function readSidebarWidth(): number {
  if (typeof window === "undefined") return SIDEBAR_DEFAULT_WIDTH;
  const saved = window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
  if (!saved) return SIDEBAR_DEFAULT_WIDTH;
  const width = Number.parseInt(saved, 10);
  return width >= SIDEBAR_MIN_WIDTH && width <= SIDEBAR_MAX_WIDTH
    ? width
    : SIDEBAR_DEFAULT_WIDTH;
}

const SidebarCollapseContext = createContext<SidebarCollapseContextValue>({
  overrideHidden: false,
  previewActive: false,
  sidebarWidth: SIDEBAR_DEFAULT_WIDTH,
  setSidebarWidth: () => {},
  requestHide: () => {},
  requestShow: () => {},
  setPreviewActive: () => {},
  toggleHidden: () => {},
});

export function SidebarCollapseProvider({ children }: { children: ReactNode }) {
  const [overrideHidden, setOverrideHidden] = useState(false);
  const [previewActive, setPreviewActive] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState(readSidebarWidth);
  const requestHide = useCallback(() => setOverrideHidden(true), []);
  const requestShow = useCallback(() => setOverrideHidden(false), []);
  const toggleHidden = useCallback(() => setOverrideHidden((h) => !h), []);

  const value = useMemo(
    () => ({
      overrideHidden,
      previewActive,
      sidebarWidth,
      setSidebarWidth,
      requestHide,
      requestShow,
      setPreviewActive,
      toggleHidden,
    }),
    [
      overrideHidden,
      previewActive,
      sidebarWidth,
      requestHide,
      requestShow,
      toggleHidden,
    ],
  );

  return (
    <SidebarCollapseContext.Provider value={value}>
      <div
        className="contents"
        style={{ "--sidebar-user-width": `${sidebarWidth}px` } as CSSProperties}
      >
        {children}
      </div>
    </SidebarCollapseContext.Provider>
  );
}

export function useSidebarCollapse(): SidebarCollapseContextValue {
  return useContext(SidebarCollapseContext);
}
