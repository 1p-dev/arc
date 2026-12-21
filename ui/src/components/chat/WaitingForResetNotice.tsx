import { createContext, useContext, type ReactNode } from "react";
import { Clock } from "lucide-react";
import { useChatComposer } from "@/components/assistant-ui/AgentRuntimeProvider";
import { Button } from "@/components/ui/button";
import { noticeClassName } from "@/components/ui/notice";
import type { CooldownWaitInfo } from "@/hooks/useChatSync";
import { formatExactInstant } from "@/lib/duration";
import { formatAvailabilityUntil } from "@/lib/modelAvailability";
import { requestModelSelection } from "@/lib/selectModelEvent";
import { cn } from "@/lib/utils";

const ChatCooldownWaitContext = createContext<CooldownWaitInfo | null>(null);

/**
 * Publishes the open chat's active account-cooldown wait (`useChatSync().cooldownWait`)
 * to the thread's above-composer slot and the composer's Stop control. Kept in its own
 * module so existing tests that mock `AgentRuntimeProvider` stay unaffected.
 */
export function ChatCooldownWaitProvider({
  value,
  children,
}: {
  value: CooldownWaitInfo | null;
  children: ReactNode;
}) {
  return <ChatCooldownWaitContext.Provider value={value}>{children}</ChatCooldownWaitContext.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useChatCooldownWait(): CooldownWaitInfo | null {
  return useContext(ChatCooldownWaitContext);
}

export interface WaitingForResetNoticeProps {
  /** Account display name as shown on the Accounts page (e.g. "D1"). Falls back to "the account" when absent. */
  account?: string | null;
  /** Reset timestamp (epoch ms or ISO 8601 string) or already-formatted clock time. */
  until: number | string;
  /** Optional clock reference for formatting (defaults to `Date.now()`). */
  now?: number;
  onSwitchModel?: () => void;
  onRunNow?: () => void;
  className?: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function isSameCalendarDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function calendarDaysAhead(at: Date, today: Date): number {
  const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  return Math.round((startOfDay(at) - startOfDay(today)) / DAY_MS);
}

function formatResetPhrase(
  until: number | string,
  now: number,
): { prefix: string; timeText: string; exactTitle?: string } {
  const parsed = typeof until === "number" ? until : Date.parse(until);
  if (Number.isNaN(parsed)) {
    return { prefix: "at ", timeText: String(until) };
  }
  const at = new Date(parsed);
  const today = new Date(now);
  const clock = formatAvailabilityUntil(parsed);
  const exactTitle = formatExactInstant(parsed);
  if (isSameCalendarDay(at, today)) {
    return { prefix: "at ", timeText: clock, exactTitle };
  }
  // Always name the day and clock time across calendar days (never a relative
  // "in 45 minutes" that freezes stale right past midnight).
  const days = calendarDaysAhead(at, today);
  if (days === 1) {
    return { prefix: "", timeText: `tomorrow at ${clock}`, exactTitle };
  }
  if (days === -1) {
    return { prefix: "", timeText: `yesterday at ${clock}`, exactTitle };
  }
  if (Math.abs(days) < 7) {
    return {
      prefix: "",
      timeText: `${at.toLocaleDateString(undefined, { weekday: "long" })} at ${clock}`,
      exactTitle,
    };
  }
  if (at.getFullYear() === today.getFullYear()) {
    return {
      prefix: "",
      timeText: `${at.toLocaleDateString(undefined, { day: "numeric", month: "short" })} at ${clock}`,
      exactTitle,
    };
  }
  return {
    prefix: "",
    timeText: `${at.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })} at ${clock}`,
    exactTitle,
  };
}

/**
 * One-line notice above the composer while a chat waits for a cooled account to reset.
 *
 * Reuses the house notice surface (`noticeClassName` with `layout = false`, warning tone
 * and accent bar for an automatic wait, `--shadow-surface` elevation instead of a border
 * ring, no spinner so a waiting chat stays render-idle) and house `Button` controls sized
 * `h-8 text-xs` on desktop and `h-11` on phone touch widths.
 */
export function WaitingForResetNotice({
  account,
  until,
  now = Date.now(),
  onSwitchModel,
  onRunNow,
  className,
}: WaitingForResetNoticeProps) {
  const accountLabel = typeof account === "string" && account.trim() ? account.trim() : null;
  const { prefix, timeText, exactTitle } = formatResetPhrase(until, now);

  return (
    <div
      role="status"
      aria-live="polite"
      data-notice="warning"
      data-waiting-for-reset-notice="true"
      className={cn(
        noticeClassName({ tone: "warning", accent: true }, false),
        "flex flex-col gap-2.5 bg-card px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3 sm:py-2",
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <Clock className="h-4 w-4 shrink-0 text-[hsl(var(--tone-warning-fg))]" aria-hidden="true" />
        <p className="min-w-0 text-[13px] leading-snug text-foreground">
          Waiting for {accountLabel ? <span className="font-medium">{accountLabel}</span> : "the account"} to reset{" "}
          {prefix}
          <span className="font-medium tabular-nums" title={exactTitle}>
            {timeText}
          </span>
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1.5 max-sm:w-full">
        <Button
          type="button"
          variant="default"
          onClick={onSwitchModel}
          className="h-11 px-4 text-xs sm:h-8 sm:px-3 max-sm:flex-1"
        >
          Switch model
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={onRunNow}
          className="h-11 px-4 text-xs sm:h-8 sm:px-3 max-sm:flex-1"
        >
          Run now
        </Button>
      </div>
    </div>
  );
}

function ChatWaitingForResetLineInner({ cooldownWait }: { cooldownWait: CooldownWaitInfo }) {
  const { resumeQueue } = useChatComposer();
  return (
    <div
      data-waiting-for-reset-slot="true"
      className="relative z-[45] px-3 pb-2 sm:px-0 group-has-[[data-agent-strip-visible]]/above-composer:pt-5 sm:group-has-[[data-agent-strip-visible]]/above-composer:pt-4"
    >
      <WaitingForResetNotice
        account={cooldownWait.account}
        until={cooldownWait.until}
        onSwitchModel={requestModelSelection}
        onRunNow={resumeQueue}
      />
    </div>
  );
}

/** Thread above-composer line wired to the live cooldown wait state. */
export function ChatWaitingForResetLine() {
  const cooldownWait = useChatCooldownWait();
  if (!cooldownWait) return null;
  return <ChatWaitingForResetLineInner cooldownWait={cooldownWait} />;
}
