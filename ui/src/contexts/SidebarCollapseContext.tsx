/* eslint-disable react-refresh/only-export-components */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";

export interface SidebarCollapseContextValue {
  /**
   * When true, a wide preview has taken the sidebar's room (B10). Kept apart
   * from `hidden`: it also flattens the composer and the thread, and in this
   * state the top-left icon's job is `requestShow`.
   */
  overrideHidden: boolean;
  /**
   * When true, a preview is active: the top-left icon then hides through the
   * preview's own `requestHide` rather than the persisted choice (B10).
   */
  previewActive: boolean;
  /**
   * The sidebar is off the page column (private-repo/1p/plans/ui-shell/ rulings 14 and 19):
   * only the top-left icon is left, and resting on it peeks the sidebar over
   * the page. The operator's choice, persisted under `aa:sidebarHidden` (B8),
   * unless a page has its own say while it is on (`setRouteHidden`, B9).
   */
  hidden: boolean;
  /** Hides or pins the sidebar. Ends a peek in the same commit. */
  setHidden: Dispatch<SetStateAction<boolean>>;
  /**
   * A page's say over `hidden` while it is on: a job's own page hides the
   * sidebar to make room for its own (B9). True or false while the page is
   * on, null when it leaves, which restores the operator's choice. It is never
   * persisted, so a visit does not rewrite what the operator chose.
   */
  setRouteHidden: (hidden: boolean | null) => void;
  /**
   * While hidden: the sidebar is showing over the page because the pointer
   * rests on the icon (rulings 15 to 17, useSidebarPeek). Never true while
   * the sidebar is pinned.
   */
  peeking: boolean;
  setPeeking: Dispatch<SetStateAction<boolean>>;
  /** The operator's persisted expanded sidebar width, shared with the header. */
  sidebarWidth: number;
  setSidebarWidth: (width: number) => void;
  requestHide: () => void;
  requestShow: () => void;
  setPreviewActive: (active: boolean) => void;
  /** Flips the preview override (`overrideHidden`), not `hidden`. */
  toggleHidden: () => void;
}

export const SIDEBAR_WIDTH_STORAGE_KEY = "aa:sidebarWidth";
export const SIDEBAR_HIDDEN_STORAGE_KEY = "aa:sidebarHidden";
/** The list's width until the person drags its edge: room for a chat's two lines. A stored width still wins. */
export const SIDEBAR_DEFAULT_WIDTH = 320;
export const SIDEBAR_MIN_WIDTH = 220;
export const SIDEBAR_MAX_WIDTH = 420;

function readSidebarWidth(): number {
  if (typeof window === "undefined") return SIDEBAR_DEFAULT_WIDTH;
  const saved = window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
  if (!saved) return SIDEBAR_DEFAULT_WIDTH;
  const width = Number.parseInt(saved, 10);
  return width >= SIDEBAR_MIN_WIDTH && width <= SIDEBAR_MAX_WIDTH
    ? width
    : SIDEBAR_DEFAULT_WIDTH;
}

/** "1" hidden, "0" shown; anything else, or no storage at all, reads as shown. */
function readSidebarHidden(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * The value outside a provider. A test that mocks `useSidebarCollapse` spreads
 * this before its overrides, so a field added here never throws there.
 */
export const SIDEBAR_COLLAPSE_DEFAULT_VALUE: SidebarCollapseContextValue = {
  overrideHidden: false,
  previewActive: false,
  hidden: false,
  setHidden: () => {},
  setRouteHidden: () => {},
  peeking: false,
  setPeeking: () => {},
  sidebarWidth: SIDEBAR_DEFAULT_WIDTH,
  setSidebarWidth: () => {},
  requestHide: () => {},
  requestShow: () => {},
  setPreviewActive: () => {},
  toggleHidden: () => {},
};

const SidebarCollapseContext = createContext<SidebarCollapseContextValue>(
  SIDEBAR_COLLAPSE_DEFAULT_VALUE,
);

/**
 * The two layers under `hidden`: the operator's persisted choice, and a page's
 * say over it while that page is on. The page's layer wins while it is set.
 */
interface HiddenLayers {
  user: boolean;
  route: boolean | null;
}

/**
 * The preview/side-chat hold layers: explicit holds come from mounted surfaces
 * (`ChatArtifactWorkspace`, `PageWithTabs`, `SiteAssistSidebarFloat`), while
 * `expected` is the speculative hold from `previewExpected` before a chat
 * mounts. Keeping `expected` apart ensures leaving before the chat is drawn
 * releases only what `previewExpected` took, leaving a drawn chat's hold, a
 * page's own tabs and the side chat's hold on the sidebar intact.
 */
interface PreviewHold {
  overrideHidden: boolean;
  previewActive: boolean;
  expected: boolean;
}

export function SidebarCollapseProvider({
  children,
  persistHidden = true,
  previewExpected = false,
}: {
  children: ReactNode;
  /**
   * False for a shell with no sidebar of its own (the compact presentation,
   * CompactLayout): it starts shown and never reads or writes the main app's
   * `aa:sidebarHidden`, which it shares an origin with.
   */
  persistHidden?: boolean;
  /**
   * The page on screen is a chat this browser last saw with its tabs open on a
   * desktop (Layout reads it from the path, lib/chat-panels-memory.ts). The
   * chat itself takes the sidebar's room for its tabs only once it is drawn,
   * which waits for the agent list, so until then the sidebar painted pinned
   * and slid away a moment later (Frank, 2026-11-15: "when preview is open the
   * side panel should be in collapsed mode"). This starts the preview's hold
   * on the first render, and takes it in the render that moves to such a chat;
   * the chat confirms or gives it back when it is drawn. Never persisted: the
   * operator's own `aa:sidebarHidden` stays theirs for chats without tabs.
   */
  previewExpected?: boolean;
}) {
  const [hold, setHold] = useState<PreviewHold>(() => ({
    overrideHidden: false,
    previewActive: false,
    expected: previewExpected,
  }));
  const [previewExpectedSeen, setPreviewExpectedSeen] = useState(previewExpected);
  if (previewExpectedSeen !== previewExpected) {
    setPreviewExpectedSeen(previewExpected);
    setHold((current) =>
      current.expected === previewExpected
        ? current
        : { ...current, expected: previewExpected },
    );
  }
  const overrideHidden = hold.overrideHidden || hold.expected;
  const previewActive = hold.previewActive || hold.expected;
  const [layers, setLayers] = useState<HiddenLayers>(() => ({
    user: persistHidden ? readSidebarHidden() : false,
    route: null,
  }));
  const [peeking, setPeeking] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState(readSidebarWidth);
  const requestHide = useCallback(() => {
    setHold((current) =>
      current.overrideHidden ? current : { ...current, overrideHidden: true },
    );
  }, []);
  const requestShow = useCallback(() => {
    setHold((current) =>
      current.overrideHidden ? { ...current, overrideHidden: false } : current,
    );
  }, []);
  const setPreviewActive = useCallback((active: boolean) => {
    setHold((current) =>
      current.previewActive === active && !current.expected
        ? current
        : { ...current, previewActive: active, expected: false },
    );
  }, []);
  const toggleHidden = useCallback(() => {
    setHold((current) => ({
      ...current,
      overrideHidden: !(current.overrideHidden || current.expected),
      expected: false,
    }));
  }, []);

  const hidden = layers.route ?? layers.user;

  // Writes whichever layer is in charge: the page's while it has a say, the
  // operator's otherwise. A peek only exists while hidden, and ending it here
  // keeps "pinned and peeking" from ever committing together.
  const setHidden = useCallback<Dispatch<SetStateAction<boolean>>>((value) => {
    setLayers((current) => {
      const effective = current.route ?? current.user;
      const next = typeof value === "function" ? value(effective) : value;
      if (next === effective) return current;
      return current.route === null
        ? { ...current, user: next }
        : { ...current, route: next };
    });
    setPeeking(false);
  }, []);

  const setRouteHidden = useCallback((route: boolean | null) => {
    setLayers((current) => (current.route === route ? current : { ...current, route }));
    setPeeking(false);
  }, []);

  // Only the operator's choice is persisted (B8). The page's layer never is,
  // so a reload inside a job page cannot turn its auto-hide into the choice.
  useEffect(() => {
    if (!persistHidden) return;
    try {
      window.localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, layers.user ? "1" : "0");
    } catch {
      // Storage can be unavailable (a private window, a blocked origin); the
      // choice then lasts the session.
    }
  }, [layers.user, persistHidden]);

  const value = useMemo(
    () => ({
      overrideHidden,
      previewActive,
      hidden,
      setHidden,
      setRouteHidden,
      peeking,
      setPeeking,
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
      hidden,
      setHidden,
      setRouteHidden,
      peeking,
      sidebarWidth,
      requestHide,
      requestShow,
      setPreviewActive,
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
