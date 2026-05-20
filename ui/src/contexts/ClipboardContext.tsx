/* eslint-disable react-refresh/only-export-components */
import { createContext, useCallback, useContext, useState } from "react";
import type { ReactNode } from "react";
import type { WorkspaceDirEntry } from "@/gateway/jobsApi";

export type ClipboardMode = "cut" | "copy";

export interface ClipboardState {
  entries: WorkspaceDirEntry[];
  sourceWorkspaceId: string;
  mode: ClipboardMode;
}

interface ClipboardContextValue {
  clipboard: ClipboardState | null;
  setClipboard: (state: ClipboardState | null) => void;
  clearClipboard: () => void;
}

const ClipboardContext = createContext<ClipboardContextValue>({
  clipboard: null,
  setClipboard: () => {},
  clearClipboard: () => {},
});

export function ClipboardProvider({ children }: { children: ReactNode }) {
  const [clipboard, setClipboard] = useState<ClipboardState | null>(null);

  const clearClipboard = useCallback(() => setClipboard(null), []);

  return (
    <ClipboardContext.Provider value={{ clipboard, setClipboard, clearClipboard }}>
      {children}
    </ClipboardContext.Provider>
  );
}

export function useClipboard() {
  return useContext(ClipboardContext);
}