import { createContext, useContext } from "react";

export const OfflineReadingModeContext = createContext(false);

export function useOfflineReadingMode(): boolean {
  return useContext(OfflineReadingModeContext);
}
