import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { Plus } from "lucide-react";

/**
 * Lets the Accounts page's header button (top right of the title, drawn by
 * Settings.tsx's PageHeader) open the "Add an account" dialog that
 * ProvidersSection owns in the page body -- two components sharing one
 * trigger instead of duplicating the dialog or lifting its whole state.
 */
interface ProviderAddTriggerValue {
  open: (() => void) | null;
  register: (open: (() => void) | null) => void;
  /** How many accounts the page lists, for the title; null until it has them. */
  count: number | null;
  setCount: (count: number | null) => void;
}

const ProviderAddTriggerContext = createContext<ProviderAddTriggerValue | null>(null);

export function ProviderAddTriggerProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState<(() => void) | null>(null);
  // Bails on a re-register of the same function (setOpen's own Object.is
  // check does this for the state), and the context value is memoized so a
  // bailed update never hands consumers a new object to re-render for --
  // without this a page re-render and the registration effect it triggers
  // can keep re-creating each other.
  const register = useCallback((fn: (() => void) | null) => setOpen(() => fn), []);
  const [count, setCount] = useState<number | null>(null);
  const value = useMemo(() => ({ open, register, count, setCount }), [open, register, count]);
  return (
    <ProviderAddTriggerContext.Provider value={value}>
      {children}
    </ProviderAddTriggerContext.Provider>
  );
}

/**
 * Called by ProvidersSection with its own `openModal`, or `null` while there
 * is nothing to add to yet -- the empty state carries its own quick-add CTA,
 * so the header button hides rather than duplicating it.
 */
export function useRegisterProviderAddTrigger(open: (() => void) | null) {
  const ctx = useContext(ProviderAddTriggerContext);
  useEffect(() => {
    ctx?.register(open);
    return () => ctx?.register(null);
  }, [ctx, open]);
}

/**
 * Called by ProvidersSection with the number of accounts it lists (null while
 * it has none to count), so the page title carries the count and the list
 * needs no heading of its own.
 */
export function useRegisterAccountCount(count: number | null) {
  const ctx = useContext(ProviderAddTriggerContext);
  const setCount = ctx?.setCount;
  useEffect(() => {
    setCount?.(count);
    return () => setCount?.(null);
  }, [setCount, count]);
}

/** The count beside the Accounts page title, or nothing until there is one. */
export function useAccountCount(): number | null {
  return useContext(ProviderAddTriggerContext)?.count ?? null;
}

/** The Accounts page title row's own action -- hidden until a trigger registers. */
export function ProviderAddButton() {
  const ctx = useContext(ProviderAddTriggerContext);
  if (!ctx?.open) return null;
  return (
    <button
      onClick={ctx.open}
      className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-primary text-primary-foreground text-sm font-medium hover:bg-primary/90 transition-colors whitespace-nowrap"
    >
      <Plus className="w-3.5 h-3.5 shrink-0" />
      Add an account
    </button>
  );
}
