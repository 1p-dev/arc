import { useState } from "react";
import { AlertTriangle, ChevronDown, ChevronUp, X } from "lucide-react";
import { useReadiness } from "./OnboardingGate";

const DISMISS_KEY = "oc:plugin-banner-dismissed";

function isDismissed(): boolean {
  try {
    return sessionStorage.getItem(DISMISS_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * Non-blocking banner shown when the team-orchestration plugin is not installed.
 * Dismissible per session. Auto-hides when the plugin becomes available.
 */
export function PluginBanner() {
  const { hasPlugin } = useReadiness();
  const [dismissed, setDismissed] = useState(isDismissed);
  const [expanded, setExpanded] = useState(false);

  // Don't render if plugin is present, not yet checked, or dismissed.
  if (hasPlugin !== false || dismissed) return null;

  const handleDismiss = () => {
    setDismissed(true);
    try {
      sessionStorage.setItem(DISMISS_KEY, "1");
    } catch { /* ignore */ }
  };

  return (
    <div className="mx-auto max-w-5xl px-6 pt-4">
      <div className="rounded-lg border border-[hsl(var(--status-warn)/0.3)] bg-[hsl(var(--status-warn)/0.12)] px-4 py-3">
        <div className="flex items-start gap-3">
          <AlertTriangle className="w-4 h-4 text-[hsl(var(--status-warn))] mt-0.5 shrink-0" />
          <div className="flex-1 min-w-0">
            <p className="text-sm font-medium text-foreground">
              Team orchestration plugin not installed
            </p>
            <p className="text-xs text-muted-foreground mt-0.5">
              Jobs, workspaces, and team features require the orchestration plugin.
              The gateway will restart automatically once installed.
            </p>
            <button
              onClick={() => setExpanded((v) => !v)}
              className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground mt-2 transition-colors"
            >
              {expanded ? "Hide" : "Show"} installation instructions
              {expanded ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
            </button>
            {expanded && (
              <div className="mt-3 space-y-2 text-xs text-muted-foreground">
                <p>On the gateway host, run:</p>
                <code className="block bg-muted rounded px-3 py-2 font-mono text-foreground text-xs">
                  openclaw plugins install team-orchestration
                </code>
                <p>
                  Then restart the gateway. The UI will detect the plugin automatically.
                </p>
              </div>
            )}
          </div>
          <button
            onClick={handleDismiss}
            className="text-muted-foreground hover:text-foreground transition-colors shrink-0"
            title="Dismiss"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>
    </div>
  );
}
