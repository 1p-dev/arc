import { AlertTriangle, ChevronRight, CirclePause, ShieldAlert } from "lucide-react";
import { Link } from "react-router-dom";

import { useEngramCoordinator } from "@/hooks/useEngramCoordinator";
import { formatEngramTime } from "@/lib/engram-format";
import { cn } from "@/lib/utils";
import { noticeClassName } from "@/components/ui/notice";

export function EngramCoordinatorAlert() {
  const { data, error, capable } = useEngramCoordinator(1);
  if (capable === false) return null;
  if (error) {
    return (
      <section role="alert" aria-label="Engram coordinator status">
        <Link
          to="/admin/engram"
          className={cn(
            noticeClassName({ tone: "danger", accent: true }, false),
            "flex items-start gap-3 px-[14px] py-3 transition-shadow hover:[--notice-shadow:var(--shadow-raised)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          )}
        >
          <AlertTriangle aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-[hsl(var(--notice-icon))]" />
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold text-foreground">Engram status is unavailable</h2>
            <p className="mt-0.5 text-xs text-muted-foreground">The latest coordinator check failed. Review Engram before relying on the last known state.</p>
            <p className="mt-1 line-clamp-2 text-xs">{error}</p>
          </div>
          <ChevronRight aria-hidden className="mt-1 h-4 w-4 shrink-0 text-muted-foreground" />
        </Link>
      </section>
    );
  }
  if (!data) return null;

  const { settings, pause } = data;
  const circuitDisabled = settings.circuitDisabledAt !== null;
  const runtimeUnavailable = pause.code === "runtime_unavailable";
  const cooldown = pause.code === "cooldown" ||
    (settings.cooldownUntil !== null && settings.cooldownUntil > Date.now());
  // A non-zero failure streak is NOT on its own a dashboard alert. Every
  // suspicious failure arms a cooldown, so the cooldown branch already covers a
  // fresh failure. Once that cooldown lapses -- or the operator clears it,
  // which deliberately does NOT reset the streak ("Clear cooldown" says so in
  // as many words) -- Engram is enabled and armed for a probationary run, and
  // there is nothing left for the operator to do from here. Alerting on the
  // streak alone left an un-dismissable "Engram needs attention" banner sitting
  // there after the operator had already acted, with no control that could
  // clear it. The streak stays visible on the Engram page, where it is
  // actionable and in context.
  if (!circuitDisabled && settings.enabled && !runtimeUnavailable && !cooldown) return null;

  const title = circuitDisabled
    ? "Engram is safety-locked"
    : !settings.enabled
      ? "Engram is switched off"
      : runtimeUnavailable
        ? "Engram runtime is unavailable"
        : "Engram is in safety cooldown";
  const description = circuitDisabled
    ? "Seven consecutive Engram runs failed. Review the history, then explicitly re-enable Engram."
    : !settings.enabled
      ? "No new Memory Space sleep runs will start until an operator switches Engram on."
      : runtimeUnavailable
        ? "The coordinator cannot verify or start sleep runs. Review Engram before relying on scheduled memory processing."
        : `New sleep runs are paused until ${formatEngramTime(settings.cooldownUntil)}. The next run will start alone as a probation check.`;
  const destructive = circuitDisabled;
  const muted = !settings.enabled && !circuitDisabled;
  const Icon = circuitDisabled ? ShieldAlert : muted ? CirclePause : AlertTriangle;
  const detail = runtimeUnavailable ? pause.reason : settings.lastFailureReason;

  return (
    <section
      role={circuitDisabled || runtimeUnavailable || cooldown ? "alert" : "status"}
      aria-label="Engram coordinator status"
    >
      <Link
        to="/admin/engram"
        className={cn(
          noticeClassName({ tone: destructive ? "danger" : muted ? "neutral" : "warning", accent: !muted }, false),
          "group flex items-start gap-3 px-[14px] py-3 transition-shadow hover:[--notice-shadow:var(--shadow-raised)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        )}
      >
        <Icon aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-[hsl(var(--notice-icon))]" />
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold text-foreground">{title}</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
          {detail && !muted ? (
            <p className="mt-1 line-clamp-2 text-xs">
              {detail}
            </p>
          ) : null}
        </div>
        <ChevronRight aria-hidden className="mt-1 h-4 w-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 motion-reduce:transform-none motion-reduce:transition-none" />
      </Link>
    </section>
  );
}

export default EngramCoordinatorAlert;
