import { useEffect, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { appFrameSrc } from "@/lib/app-routes";
import { cn } from "@/lib/utils";
import { AppFrame, type AppFrameFault } from "./AppFrame";
import { useAppSession, type AppSessionOptions, type AppSessionState } from "./useAppSession";

/**
 * One of Arc's own apps in its sandboxed frame, with the notices around it: opening, an error, a session that ended
 * and a frame that broke its rules, each with "Open the app again" where that helps. The page, a panel tab and a
 * window all show an app through this.
 *
 * The frame's address is fixed when the app opens, from `initialQuery`: what the app later says it shows (`onView`) is
 * kept by the place and never put back on the frame, so the frame is never reloaded under the person's hand. A reload
 * of the place, or a pop-out, opens it from the kept view.
 */

const FAULT_WORDS: Record<AppFrameFault, string> = {
  left: "The app left its page, so its connection to Arc was closed.",
  "lost-sandbox": "This app could not be kept apart from the rest of Arc, so it was closed.",
  "second-ready": "The app asked to connect a second time, so it was closed.",
};

function Notice({ role, message, onReopen }: { role: "status" | "alert"; message: string; onReopen?: () => void }) {
  return (
    <div role={role} className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-sm">
      <p className="max-w-sm text-muted-foreground">{message}</p>
      {onReopen ? (
        <Button variant="outline" size="sm" onClick={onReopen}>
          Open the app again
        </Button>
      ) : null}
    </div>
  );
}

export type AppViewProps = AppSessionOptions & {
  /** The query the frame opens with (`?chat=<key>`), read once. */
  initialQuery: string;
  className?: string;
  /** Hears the app's state, for a place that shows the app's title around it. */
  onState?: (state: AppSessionState) => void;
};

export function AppView({ initialQuery, className, onState, ...options }: AppViewProps) {
  const { state, reopen } = useAppSession(options);
  useEffect(() => {
    onState?.(state);
  }, [onState, state]);
  const [query] = useState(initialQuery);
  const [fault, setFault] = useState<{ instanceId: string; message: string } | null>(null);
  const faultMessage = state.status === "ready" && fault?.instanceId === state.session.instanceId ? fault.message : null;

  let body: ReactNode;
  if (state.status === "loading") body = <Notice role="status" message="Opening the app…" />;
  else if (state.status === "error") body = <Notice role="alert" message={state.message} />;
  else if (state.status === "ended") body = <Notice role="alert" message={state.message} onReopen={reopen} />;
  else if (faultMessage) body = <Notice role="alert" message={faultMessage} onReopen={reopen} />;
  else {
    const { session, host } = state;
    body = (
      <AppFrame
        src={appFrameSrc(session.src, query)}
        instanceId={session.instanceId}
        title={state.app.title}
        onPort={host.attachPort}
        onFault={(kind) => {
          host.dispose();
          setFault({ instanceId: session.instanceId, message: FAULT_WORDS[kind] });
        }}
        className="h-full w-full border-0 bg-card"
      />
    );
  }
  return (
    <div className={cn("h-full min-h-0 w-full", className)} data-app-view={options.name} data-app-place={options.place}>
      {body}
    </div>
  );
}
