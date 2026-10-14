import { Button } from "@/components/ui/button";

/**
 * What the app shows instead of a blank page when a render error escapes every
 * other boundary (mounted around the whole app in `main.tsx`).
 *
 * React unmounts the entire tree on an uncaught render error. In a browser tab
 * the operator can reload; an installed PWA has no reload button, so the blank
 * page stayed until the app was restarted. The commonest way here is a lazy
 * chunk that is gone after a deploy: `lazyWithRetry` reloads once, and a
 * second failure inside its window is thrown on to a boundary that did not
 * exist.
 *
 * Deliberately self-contained: it renders outside every provider, so it may
 * not use the router, the theme, the gateway or any context.
 */
export function AppCrashScreen({ onReload = () => window.location.reload() }: { onReload?: () => void }) {
  return (
    <div role="alert" className="flex min-h-screen items-center justify-center bg-background p-6 text-foreground">
      <div className="max-w-sm text-center">
        <h1 className="mb-2 text-lg font-semibold">Something went wrong</h1>
        <p className="mb-4 text-sm text-muted-foreground">
          Player One ran into a problem it could not recover from on this screen. Reloading usually fixes it.
        </p>
        <Button onClick={onReload}>Reload</Button>
      </div>
    </div>
  );
}
