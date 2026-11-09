import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { Plus } from "lucide-react";

/**
 * Lets the Providers page's header button (top right of the title, drawn by
 * Settings.tsx's PageHeader) open the "Add provider" dialog that
 * ProvidersSection owns in the page body -- two components sharing one
 * trigger instead of duplicating the dialog or lifting its whole state.
 */
interface ProviderAddTriggerValue {
  open: (() => void) | null;
  register: (open: (() => void) | null) => void;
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
  const value = useMemo(() => ({ open, register }), [open, register]);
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

/** The Providers page title row's own action -- hidden until a trigger registers. */
export function ProviderAddButton() {
  const ctx = useContext(ProviderAddTriggerContext);
  if (!ctx?.open) return null;
  return (
    <button
      onClick={ctx.open}
      className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-primary text-primary-foreground text-sm font-medium hover:bg-primary/90 transition-colors whitespace-nowrap"
    >
      <Plus className="w-3.5 h-3.5 shrink-0" />
      Add provider
    </button>
  );
}
