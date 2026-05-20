/* eslint-disable react-refresh/only-export-components */
import { createContext, useCallback, useContext, useState } from "react";
import type { ReactNode } from "react";

interface PageSubtitleContextValue {
  subtitles: Record<string, string>;
  setSubtitle: (path: string, subtitle: string) => void;
}

const PageSubtitleContext = createContext<PageSubtitleContextValue>({
  subtitles: {},
  setSubtitle: () => {},
});

export function PageSubtitleProvider({ children }: { children: ReactNode }) {
  const [subtitles, setSubtitles] = useState<Record<string, string>>({});

  const setSubtitle = useCallback((path: string, subtitle: string) => {
    setSubtitles((prev) => {
      if (prev[path] === subtitle) return prev;
      return { ...prev, [path]: subtitle };
    });
  }, []);

  return (
    <PageSubtitleContext.Provider value={{ subtitles, setSubtitle }}>
      {children}
    </PageSubtitleContext.Provider>
  );
}

export function usePageSubtitle(path: string): string | undefined {
  return useContext(PageSubtitleContext).subtitles[path];
}

export function useSetPageSubtitle(path: string): (subtitle: string) => void {
  const { setSubtitle } = useContext(PageSubtitleContext);
  return useCallback((subtitle: string) => setSubtitle(path, subtitle), [setSubtitle, path]);
}