/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext, useState, useCallback, type ReactNode } from "react";

interface HeaderSearchState {
  /** Current search query from the header input. */
  query: string;
  /** Pages call this to signal the header input should be interactive on their route. */
  setQuery: (q: string) => void;
}

const HeaderSearchContext = createContext<HeaderSearchState>({
  query: "",
  setQuery: () => {},
});

export function HeaderSearchProvider({ children }: { children: ReactNode }) {
  const [query, setQueryRaw] = useState("");

  const setQuery = useCallback((q: string) => {
    setQueryRaw(q);
  }, []);

  return (
    <HeaderSearchContext.Provider value={{ query, setQuery }}>
      {children}
    </HeaderSearchContext.Provider>
  );
}

/** Read/write the header search query from any page. */
export function useHeaderSearch() {
  return useContext(HeaderSearchContext);
}