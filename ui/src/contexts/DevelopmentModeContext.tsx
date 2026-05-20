/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext, useState, useCallback, type ReactNode } from "react";

const COOKIE_NAME = "aa-development-mode";

// Build-time gate. The Development toggle (and its sidebar menu) are only
// available when the deploy was built with VITE_ENABLE_DEVELOPMENT=1/true.
export const DEVELOPMENT_ENABLED = (() => {
  const v = import.meta.env.VITE_ENABLE_DEVELOPMENT;
  return v === "1" || v === "true";
})();

function readCookie(): boolean {
  try {
    const match = document.cookie.match(new RegExp(`(?:^|; )${COOKIE_NAME}=([^;]*)`));
    return match?.[1] === "1";
  } catch {
    return false;
  }
}

function writeCookie(enabled: boolean): void {
  const maxAge = 365 * 24 * 60 * 60; // 1 year
  document.cookie = `${COOKIE_NAME}=${enabled ? "1" : "0"}; path=/; max-age=${maxAge}; SameSite=Lax`;
}

interface DevelopmentModeContextValue {
  developmentMode: boolean;
  setDevelopmentMode: (enabled: boolean) => void;
  toggleDevelopmentMode: () => void;
}

const DevelopmentModeContext = createContext<DevelopmentModeContextValue>({
  developmentMode: false,
  setDevelopmentMode: () => {},
  toggleDevelopmentMode: () => {},
});

export function DevelopmentModeProvider({ children }: { children: ReactNode }) {
  const [developmentMode, setDevelopmentModeState] = useState(readCookie);

  const setDevelopmentMode = useCallback((enabled: boolean) => {
    writeCookie(enabled);
    setDevelopmentModeState(enabled);
  }, []);

  const toggleDevelopmentMode = useCallback(() => {
    setDevelopmentMode(!developmentMode);
  }, [developmentMode, setDevelopmentMode]);

  return (
    <DevelopmentModeContext.Provider value={{ developmentMode, setDevelopmentMode, toggleDevelopmentMode }}>
      {children}
    </DevelopmentModeContext.Provider>
  );
}

export function useDevelopmentMode(): DevelopmentModeContextValue {
  return useContext(DevelopmentModeContext);
}