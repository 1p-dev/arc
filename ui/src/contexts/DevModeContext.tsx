/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext, useState, useCallback, type ReactNode } from "react";

const COOKIE_NAME = "aa-dev-mode";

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

interface DevModeContextValue {
  devMode: boolean;
  setDevMode: (enabled: boolean) => void;
  toggleDevMode: () => void;
}

const DevModeContext = createContext<DevModeContextValue>({
  devMode: false,
  setDevMode: () => {},
  toggleDevMode: () => {},
});

export function DevModeProvider({ children }: { children: ReactNode }) {
  const [devMode, setDevModeState] = useState(readCookie);

  const setDevMode = useCallback((enabled: boolean) => {
    writeCookie(enabled);
    setDevModeState(enabled);
  }, []);

  const toggleDevMode = useCallback(() => {
    setDevMode(!devMode);
  }, [devMode, setDevMode]);

  return (
    <DevModeContext.Provider value={{ devMode, setDevMode, toggleDevMode }}>
      {children}
    </DevModeContext.Provider>
  );
}

export function useDevMode(): DevModeContextValue {
  return useContext(DevModeContext);
}