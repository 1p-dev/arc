import { AlertTriangle, CirclePause, ShieldAlert } from "lucide-react";

import { useEngramCoordinator } from "@/hooks/useEngramCoordinator";
import { useRerenderAt } from "@/hooks/useRerenderAt";
import { engramCheckWords } from "@/lib/engram-check-words";
import { formatEngramTime } from "@/lib/engram-format";
import { DashboardAlertCard } from "./DashboardAlertCard";

export function EngramCoordinatorAlert() {
  const { data, error, capable } = useEngramCoordinator(1);
  useRerenderAt(data?.pause.check?.nextTryAt ?? null);
  if (capable === false) return null;
  if (error) {
    return (
      <DashboardAlertCard
        tone="danger"
        icon={AlertTriangle}
        label="Engram"
        ariaLabel="Engram coordinator status"
        href="/admin/engram"
        title="Engram status is unavailable"
        description="The latest coordinator check failed. Review Engram before relying on the last known state."
        detail={error}
      />
    );
  }
  if (!data) return null;

  const { settings, pause } = data;
  const circuitDisabled = settings.circuitDisabledAt !== null;
  const runtimeUnavailable = pause.code === "runtime_unavailable";
  // The same pause, but only the check of the Memory Spaces failed: Engram itself runs.
  const check = runtimeUnavailable && pause.check ? engramCheckWords(pause.check) : null;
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
        ? (check?.title ?? "Engram runtime is unavailable")
        : "Engram is in safety cooldown";
  const description = circuitDisabled
    ? "Seven consecutive Engram runs failed. Review the history, then explicitly re-enable Engram."
    : !settings.enabled
      ? "No new Memory Space sleep runs will start until an operator switches Engram on."
      : runtimeUnavailable
        ? (check?.text ??
          "The coordinator cannot verify or start sleep runs. Review Engram before relying on scheduled memory processing.")
        : `New sleep runs are paused until ${formatEngramTime(settings.cooldownUntil)}. The next run will start alone as a probation check.`;
  const destructive = circuitDisabled;
  const muted = !settings.enabled && !circuitDisabled;
  const Icon = circuitDisabled ? ShieldAlert : muted ? CirclePause : AlertTriangle;
  // A slow check has no error worth reading here; the Engram page keeps it.
  const detail = !runtimeUnavailable
    ? settings.lastFailureReason
    : pause.check?.state === "slow"
      ? null
      : pause.reason;

  return (
    <DashboardAlertCard
      tone={destructive ? "danger" : muted ? "neutral" : "warning"}
      icon={Icon}
      label="Engram"
      role={circuitDisabled || runtimeUnavailable || cooldown ? "alert" : "status"}
      ariaLabel="Engram coordinator status"
      href="/admin/engram"
      title={title}
      description={description}
      detail={detail && !muted ? detail : undefined}
    />
  );
}

export default EngramCoordinatorAlert;
