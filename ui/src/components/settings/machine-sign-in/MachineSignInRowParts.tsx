import type { ReactNode } from "react";
import { Check, CircleAlert, Laptop, UserX } from "lucide-react";
import { CHIP_BASE, CHIP_NEUTRAL } from "@/components/chat/model-picker/pickerStyles";
import { fmtDateTime } from "@/components/provider-detail/account-facts";
import { usageBarColor } from "@/components/UsageBar";
import type { ProviderUsageWindow } from "@/gateway/providerUsage";
import type { MachineSignInRow, MachineSignInStatus } from "@/lib/machineSignIn";
import { cn } from "@/lib/utils";

/**
 * The parts of an Accounts row for a sign-in held on a computer (Google
 * Antigravity, plan A-1126-42): its status chip beside the row's controls, the
 * line under its name (who, which plan, which computer) and its short week bar,
 * which says what is left. The usage breakdown and the way back in are under
 * the row (`MachineSignInFooter`).
 */

const STATUS: Record<
  MachineSignInStatus,
  { label: string; className: string; icon: ReactNode; title: (computer: string) => string }
> = {
  "signed-in": {
    label: "Signed in",
    className: "bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--tone-success-fg))]",
    icon: <Check aria-hidden="true" className="h-3.5 w-3.5 shrink-0" strokeWidth={2.5} />,
    title: (computer) => `Google's app on ${computer} is signed in and answered its last check.`,
  },
  "needs-verifying": {
    label: "Needs verifying",
    className: "bg-[hsl(var(--status-warn)/0.12)] text-[hsl(var(--tone-warning-fg))]",
    icon: <CircleAlert aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />,
    title: (computer) => `Google asks you to verify the account in its app on ${computer}.`,
  },
  expired: {
    label: "Expired",
    className: "text-destructive bg-[color-mix(in_srgb,hsl(var(--destructive))_12%,hsl(var(--card)))]",
    icon: <UserX aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />,
    title: (computer) => `Google's sign-in on ${computer} has expired. Sign in again with your assistant.`,
  },
};

export function MachineSignInStatusChip({ status, computer }: { status: MachineSignInStatus; computer: string }) {
  const s = STATUS[status];
  return (
    <span
      data-machine-sign-in-status={status}
      className={cn("flex h-7 items-center gap-1 whitespace-nowrap rounded px-1.5 text-xs font-medium sm:px-2", s.className)}
      title={s.title(computer)}
    >
      {s.icon}
      <span>{s.label}</span>
    </span>
  );
}

/** Under the row's name: the address (marked when only told), the plan and the computer. */
export function MachineSignInIdentity({ row, plan, computer }: { row: MachineSignInRow; plan?: string; computer: string }) {
  const parts: ReactNode[] = [];
  if (row.email) {
    parts.push(
      <span key="email" className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="min-w-0 truncate text-foreground">{row.email}</span>
        {row.emailUnchecked ? (
          <span
            data-email-unchecked
            className={cn(CHIP_BASE, CHIP_NEUTRAL)}
            title="You told your assistant this address. Arc cannot check it: only Google's app knows who is signed in."
          >
            told by you, not checked
          </span>
        ) : null}
      </span>,
    );
  }
  if (plan) {
    const lastRead = fmtDateTime(row.planAt);
    parts.push(
      <span key="plan" data-machine-plan>
        {lastRead ? `${plan} (last read ${lastRead})` : plan}
      </span>,
    );
  }
  parts.push(
    <span key="computer" className="inline-flex min-w-0 items-center gap-1" data-machine-computer>
      <Laptop aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
      <span className="sr-only">On </span>
      <span className="min-w-0 truncate">{computer}</span>
    </span>,
  );
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground" data-machine-identity>
      {parts.flatMap((part, i) => (i === 0 ? [part] : [<span key={`dot-${i}`} aria-hidden="true">·</span>, part]))}
    </div>
  );
}

/** The row's short bar for its week, filled by what is left. */
export function MachineWeekLeftBar({ window }: { window: ProviderUsageWindow }) {
  const used = Math.max(0, Math.min(100, Math.round(window.usedPercent)));
  const left = 100 - used;
  return (
    <span
      className="hidden h-1.5 w-14 shrink-0 overflow-hidden rounded-full bg-muted sm:block"
      role="meter"
      data-machine-week-left={left}
      title={`Week: ${left}% left`}
      aria-label={`Week: ${left}% left`}
      aria-valuenow={left}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <span className={`block h-full rounded-full ${usageBarColor(used)}`} style={{ width: `${left}%` }} />
    </span>
  );
}
