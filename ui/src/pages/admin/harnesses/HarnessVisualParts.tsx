import { Link } from "react-router-dom";
import { ArrowUpRight } from "lucide-react";
import { chatPathForSessionKey } from "@/lib/chat-routes";
import {
  COARSE_TOUCH_REACH,
  HARNESS_PILL_BASE,
  HARNESS_STATUS_MUTED_CLASS,
  HARNESS_STATUS_OFF_CLASS,
  HARNESS_STATUS_OK_CLASS,
  HARNESS_STATUS_WORKING_CLASS,
} from "@/lib/harness-pill-classes";
import { availabilityToneClasses } from "@/lib/modelAvailability";
import { cn } from "@/lib/utils";
import { harnessPath } from "./model";

export {
  COARSE_TOUCH_REACH,
  HARNESS_PILL_BASE,
  HARNESS_STATUS_MUTED_CLASS,
  HARNESS_STATUS_OFF_CLASS,
  HARNESS_STATUS_OK_CLASS,
  HARNESS_STATUS_WORKING_CLASS,
};

const KNOWN_HARNESS_LOGOS = new Set(["antigravity", "claude", "codex", "gemini", "copilot"]);
const MONO_DARK_INVERT_LOGOS = new Set(["antigravity", "codex", "copilot"]);

export function HarnessLogo({ id, name, className }: { id: string; name: string; className?: string }) {
  const lower = id.toLowerCase();
  if (KNOWN_HARNESS_LOGOS.has(lower)) {
    return (
      <img
        src={`/harness-logos/${lower}.svg`}
        alt=""
        aria-hidden="true"
        className={cn("h-4 w-4 shrink-0 rounded", MONO_DARK_INVERT_LOGOS.has(lower) && "dark:invert", className)}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex h-4 w-4 shrink-0 items-center justify-center rounded bg-[hsl(var(--tile-chip))] text-[10px] font-semibold text-foreground",
        className,
      )}
    >
      {name.slice(0, 1).toUpperCase()}
    </span>
  );
}

export function TabWarningBadge({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <span
      aria-label={`${count} warning${count === 1 ? "" : "s"}`}
      data-tab-warning-count={count}
      className={cn(
        "inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-semibold tabular-nums [corner-shape:round]",
        availabilityToneClasses("automatic"),
      )}
    >
      {count}
    </span>
  );
}

export function RunningChatsLink({
  count,
  label,
  firstSessionKey,
  fallbackHarnessId,
}: {
  count: number;
  label: string;
  firstSessionKey?: string;
  fallbackHarnessId?: string;
}) {
  if (count <= 0) {
    return <span className="text-xs text-muted-foreground">Idle</span>;
  }
  const to = firstSessionKey
    ? chatPathForSessionKey(firstSessionKey)
    : fallbackHarnessId
      ? harnessPath(fallbackHarnessId)
      : "/chat";
  return (
    <Link
      to={to}
      aria-label={`Open ${count} running ${label}`}
      className={cn(
        COARSE_TOUCH_REACH,
        "inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-full px-2.5 text-xs font-medium tabular-nums transition-opacity hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [corner-shape:round]",
        HARNESS_STATUS_WORKING_CLASS,
      )}
    >
      <span>{count} running</span>
      <ArrowUpRight className="h-3 w-3 shrink-0" aria-hidden="true" />
    </Link>
  );
}

/** Quiet, honest text for a field whose runtime RPC has not landed yet. Never shows fake values. */
export function NotAvailableYet({ title, className }: { title?: string; className?: string }) {
  return (
    <span title={title} data-not-available-yet className={cn("text-xs text-muted-foreground", className)}>
      Not available yet
    </span>
  );
}
