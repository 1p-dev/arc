import { useState, type ReactNode } from "react";
import { Activity, Snowflake, X } from "lucide-react";
import { toast } from "sonner";
import { clearAccountCooldown } from "@/gateway/jobsApi";
import { useGateway } from "@/gateway/hooks";
import type { CooldownRouterHold, ProviderAccountCooldown, ProviderAccountIssue } from "@/gateway/providerUsage";
import {
  isModelScopedCooldown,
  isOneOffAllowanceUsedUp,
  modelScopedCooldownLabel,
  modelScopedCooldownSentence,
} from "@/lib/cooldown-copy";
import { formatAvailabilityUntil } from "@/lib/modelAvailability";
import { cn } from "@/lib/utils";
import { ShellTouchReach } from "../corner-segments";
import { formatRemaining, resolveHeaderProviderAlert, type HeaderChip } from "./header-chips";
import { ALERT_TEXT, QUIET_ACTION_CLASS } from "./panel-classes";
import type { HeaderTileState } from "./tile-state";

/**
 * The account's alert as one line of red text, in the order the tile resolves it: a problem the account reports,
 * then a pause with its time left and "Clear cooldown" at the end of the sentence, then usage near its limit. The
 * sentence and its action share one paragraph, so it reads as one line on a desktop and two at most on a phone.
 */
export function AccountAlertLine({
  chip,
  name,
  state,
  cooled,
  healthIssue,
  now,
  onStatusRefresh,
}: {
  chip: HeaderChip;
  name: string;
  state: HeaderTileState;
  cooled: ProviderAccountCooldown | null;
  healthIssue: ProviderAccountIssue | null;
  now: number;
  onStatusRefresh: () => void;
}) {
  const gw = useGateway();
  const [holdChipKey, setHoldChipKey] = useState(chip.key);
  const [routerHold, setRouterHold] = useState<CooldownRouterHold | null>(null);
  const [clearing, setClearing] = useState(false);
  if (holdChipKey !== chip.key) {
    setHoldChipKey(chip.key);
    setRouterHold(null);
  }
  const alert = resolveHeaderProviderAlert(chip, cooled, healthIssue);
  if (!alert && !routerHold) return null;
  const line = (icon: ReactNode, children: ReactNode, alertKind: string = alert?.kind ?? "cooldown") => (
    <p data-account-alert={alertKind} className={cn("flex items-start gap-2 px-4 pb-2 text-[13px] leading-7", ALERT_TEXT)}>
      <span className="flex h-7 shrink-0 items-center">{icon}</span>
      <span className="min-w-0">{children}</span>
    </p>
  );
  const icon = (Icon: typeof X) => <Icon aria-hidden className="h-3.5 w-3.5" />;

  const runClearCooldown = async (profileId: string, confirm = false) => {
    setClearing(true);
    try {
      const result = confirm
        ? await clearAccountCooldown(gw, profileId, { confirm: true })
        : await clearAccountCooldown(gw, profileId);
      const activeHold = result?.routerHolds?.find((hold) => hold.routerStillHolding) ?? null;
      setRouterHold(activeHold);
      onStatusRefresh();
      if (activeHold) {
        toast.info(activeHold.note ?? `${name}: still held by ${chip.viaLabel ?? "the router"}`);
      } else {
        toast.success(`${name}: cooldown cleared`);
      }
    } catch (error) {
      toast.error(`Couldn't clear ${name}'s cooldown: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setClearing(false);
    }
  };

  if (routerHold?.routerStillHolding) {
    const holdUntil = routerHold.retryAt;
    return line(
      icon(Snowflake),
      <span data-router-cooldown-hold={routerHold.profileId}>
        <span className="font-semibold">Router hold:</span>{" "}
        {routerHold.note ?? `Still held by ${chip.viaLabel ?? "the router"}.`}
        {holdUntil && holdUntil > now ? (
          <>
            {" "}
            Resets {formatAvailabilityUntil(holdUntil)} (
            <span className="whitespace-nowrap font-semibold tabular-nums">{formatRemaining(holdUntil - now)}</span>).
          </>
        ) : null}{" "}
        {routerHold.requiresConfirm ? (
          <button
            type="button"
            disabled={clearing}
            onClick={() => void runClearCooldown(routerHold.profileId, true)}
            className={cn(QUIET_ACTION_CLASS, "-my-1 ml-0.5 h-7 align-middle")}
          >
            {clearing ? "Clearing…" : `Clear in ${chip.viaLabel ?? "router"}`}
            <ShellTouchReach className="-inset-2" />
          </button>
        ) : null}
      </span>,
      "cooldown",
    );
  }

  if (!alert) return null;

  if (alert.kind === "issue") {
    return line(
      icon(X),
      <>
        <span className="font-semibold">{alert.issue.title}.</span> {alert.issue.message}
        {alert.issue.detail ? <span className="block leading-5 text-muted-foreground [overflow-wrap:anywhere]">{alert.issue.detail}</span> : null}
      </>,
    );
  }
  if (alert.kind === "error") {
    const routerAccountName = chip.account?.email?.trim() || chip.account?.via?.prefix?.trim() || undefined;
    return line(
      icon(X),
      alert.error === "Signed out" ? (
        <>
          <span className="font-semibold">Signed out:</span> the sign-in has expired.{" "}
          {chip.viaLabel
            ? routerAccountName
              ? `Pick ${routerAccountName} in ${chip.viaLabel} to sign in again.`
              : `Reconnect it in ${chip.viaLabel}.`
            : "Reconnect it on the Accounts page."}
        </>
      ) : (
        <>
          <span className="font-semibold">Provider error:</span> <span className="[overflow-wrap:anywhere]">{alert.error}</span>
        </>
      ),
    );
  }
  if (alert.kind === "cooldown") {
    const { profileId, until, reason } = alert.cooldown;
    const modelScoped = isModelScopedCooldown(alert.cooldown);
    const pauseCause =
      reason === "router_unavailable"
        ? `unavailable in ${chip.viaLabel ?? "CLIProxyAPI"}`
        : "over its usage limit";
    return line(
      icon(Snowflake),
      <>
        {modelScoped ? (
          <>
            <span className="font-semibold">{modelScopedCooldownLabel(alert.cooldown)}:</span>{" "}
            {modelScopedCooldownSentence(alert.cooldown, now)}{" "}
          </>
        ) : isOneOffAllowanceUsedUp(alert.cooldown) ? (
          <>
            <span className="font-semibold">Paused</span>, its allowance is used up.{" "}
          </>
        ) : (
          <>
            <span className="font-semibold">Paused</span>, {pauseCause}. Back{" "}
            {until > now ? (
              <>
                in <span className="whitespace-nowrap font-semibold tabular-nums">{formatRemaining(until - now)}</span>
              </>
            ) : (
              "any moment"
            )}
            .{" "}
          </>
        )}
        {/* A harness's own sign-in (no profileId) rests on its own limit: there is no cooldown of Arc's to clear. */}
        {profileId ? (
          <button
            type="button"
            disabled={clearing}
            onClick={() => void runClearCooldown(profileId, false)}
            className={cn(QUIET_ACTION_CLASS, "-my-1 ml-0.5 h-7 align-middle")}
          >
            {clearing ? "Clearing…" : "Clear cooldown"}
            {/* 28px tall to keep the sentence's line, so the reach is 8px a side for a finger's 44. */}
            <ShellTouchReach className="-inset-2" />
          </button>
        ) : null}
      </>,
    );
  }
  // Blocked window or usage at 85% or more: the meter is already red; the line says which limit.
  if (state.kind === "blocked") {
    return line(
      icon(Activity),
      <>
        <span className="font-semibold">Blocked:</span> {state.label} limit reached
        {state.retryAt && state.retryAt > now ? (
          <>
            . Retry in <span className="whitespace-nowrap font-semibold tabular-nums">{formatRemaining(state.retryAt - now)}</span>
          </>
        ) : null}
        .
      </>,
    );
  }
  return line(
    icon(Activity),
    state.kind === "meter" ? (
      state.reads === "left" ? (
        <>
          <span className="font-semibold">Near its limit:</span> {100 - state.percent}% of {state.label} left.
        </>
      ) : (
        <>
          <span className="font-semibold">Near its limit:</span> {state.label} is {state.percent}% used.
        </>
      )
    ) : (
      <>
        <span className="font-semibold">Near its limit:</span> usage is at 85% or more.
      </>
    ),
  );
}
