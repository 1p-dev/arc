import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Clock } from "lucide-react";
import { useChatComposer } from "@/components/assistant-ui/AgentRuntimeProvider";
import { Button } from "@/components/ui/button";
import { noticeClassName } from "@/components/ui/notice";
import { useHeightReveal } from "@/components/ui-cards/components/reveal";
import type { CooldownWaitInfo } from "@/hooks/useChatSync";
import { formatResetPhrase } from "@/lib/modelAvailability";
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
  /** No model could answer and no reset is known: `until` is when Arc tries again. */
  outage?: boolean;
  /** Omit "Switch model" on surfaces with no model picker (Inbox entry). */
  hideSwitchModel?: boolean;
  /** Optional clock formatter (e.g. Inbox 24-hour clock); defaults to the user's locale format. */
  formatClock?: (until: number) => string;
  /** Optional clock reference for formatting (defaults to `Date.now()`). */
  now?: number;
  onSwitchModel?: () => void;
  onRunNow?: () => void;
  className?: string;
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
  outage,
  hideSwitchModel = false,
  formatClock,
  now = Date.now(),
  onSwitchModel,
  onRunNow,
  className,
}: WaitingForResetNoticeProps) {
  const accountLabel = typeof account === "string" && account.trim() ? account.trim() : null;
  const { prefix, timeText, exactTitle } = formatResetPhrase(until, now, formatClock);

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
          {outage && "No model can answer this chat right now. Arc tries again "}
          {!outage && <>Waiting for {accountLabel ? <span className="font-medium">{accountLabel}</span> : "the account"} to reset </>}
          {prefix}
          <span className="whitespace-nowrap font-medium tabular-nums" title={exactTitle}>
            {timeText}
          </span>
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1.5 max-sm:w-full">
        {!hideSwitchModel && (
          <Button
            type="button"
            variant="default"
            onClick={onSwitchModel}
            className="h-11 px-4 text-xs sm:h-8 sm:px-3 max-sm:flex-1"
          >
            Switch model
          </Button>
        )}
        <Button
          type="button"
          variant={hideSwitchModel ? "default" : "outline"}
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
      className="relative z-[45] px-3 py-2 sm:px-0 sm:pt-0 group-has-[[data-agent-strip-visible]]/above-composer:pt-5 sm:group-has-[[data-agent-strip-visible]]/above-composer:pt-4"
    >
      <WaitingForResetNotice
        account={cooldownWait.account}
        until={cooldownWait.until}
        outage={cooldownWait.outage}
        hideSwitchModel={cooldownWait.hideSwitchModel}
        formatClock={cooldownWait.formatClock}
        onSwitchModel={requestModelSelection}
        onRunNow={cooldownWait.onRunNow ?? (() => resumeQueue())}
      />
    </div>
  );
}

const REVEAL_S = 0.22;

/** Thread above-composer line wired to the live cooldown wait state. */
export function ChatWaitingForResetLine() {
  const cooldownWait = useChatCooldownWait();
  // The line opens and closes by its own height; while it closes it shows the wait that is over.
  const lastWait = useRef(cooldownWait);
  if (cooldownWait) lastWait.current = cooldownWait;
  // Set after the first commit: a line that mounts open is drawn at rest (`useHeightReveal`).
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => setOpen(cooldownWait !== null), [cooldownWait]);
  const { box, inner, collapsed } = useHeightReveal(open, REVEAL_S);
  const shown = cooldownWait ?? (collapsed ? null : lastWait.current);
  return (
    <div ref={box} {...(cooldownWait === null ? { inert: "" } : {})} className="overflow-hidden">
      <div ref={inner} className="flow-root">
        {shown ? <ChatWaitingForResetLineInner cooldownWait={shown} /> : null}
      </div>
    </div>
  );
}
