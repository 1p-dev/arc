// The telephone call block in a chat: the started card at the call's first
// marker (direction, number, provider, a live timer and a hang-up button while
// the call is live) and the ended card at its last (duration and outcome). The
// caller's words between them are CallerEntryBubble rows; the browser call's
// own marker card is untouched (ModeChangeNoticeCard in thread/cards.tsx
// branches here only for a telephony start or a paired telephony end).

import { useId, useState } from "react";
import { PhoneIncoming, PhoneOff, PhoneOutgoing } from "lucide-react";
import { toast } from "sonner";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useGateway } from "@/gateway/hooks";
import { useNow } from "@/hooks/useNow";
import { ALL_PROJECTS_TRIGGER_CLASS } from "@/lib/all-projects-tone";
import {
  describeCallOutcome,
  describeTelephonyCall,
  formatCallDuration,
  type TelephonyCallRecord,
  type TelephonyCallStart,
} from "@/lib/telephony-calls";
import { cn } from "@/lib/utils";

/** The gateway method Lane A adds in its step 5 (planning/voice/telephony-bridge-log.md, "Shared names"). */
export const PHONE_LINE_END_METHOD = "phoneLine.end";
export const HANG_UP_UNAVAILABLE_MESSAGE = "Hanging up from the chat is not available on this runtime yet.";
export const HANG_UP_PENDING_MESSAGE = "Hanging up…";
export const HANG_UP_HELP_MESSAGE = "End the telephone call for the caller.";
const HANG_UP_FAILED_MESSAGE = "The call could not be ended.";

/** Ticks once a second while mounted; mounted only while the call is live, so
 *  an ended card carries no timer. Hidden from assistive technology: the card's
 *  status text says the call is in progress once, and the digits change silently. */
function LiveCallTimer({ startedAt }: { startedAt: number }) {
  const now = useNow(1000).getTime();
  return (
    <span
      aria-hidden="true"
      data-live-call-timer
      className="font-mono text-[11px] tabular-nums text-foreground/70"
    >
      {formatCallDuration(now - startedAt)}
    </span>
  );
}

function HangUpButton({ sessionKey }: { sessionKey: string }) {
  const gateway = useGateway();
  const reasonId = useId();
  const [pending, setPending] = useState(false);
  const [unavailable, setUnavailable] = useState<string | null>(null);

  const disabledReason = pending
    ? HANG_UP_PENDING_MESSAGE
    : unavailable ?? (sessionKey ? null : "This chat cannot end the call.");
  const disabled = disabledReason !== null;
  const help = disabledReason ?? HANG_UP_HELP_MESSAGE;

  const hangUp = async () => {
    if (disabled) return;
    setPending(true);
    try {
      const response = await gateway.request(PHONE_LINE_END_METHOD, { sessionKey });
      if (!response.ok) {
        const message = response.error?.message ?? HANG_UP_FAILED_MESSAGE;
        // The gateway answers a method it does not have with
        // `unknown method: phoneLine.end` (server-methods.ts). Say so once
        // and keep the button down: retrying cannot make the method appear.
        if (/unknown method/i.test(message)) {
          setUnavailable(HANG_UP_UNAVAILABLE_MESSAGE);
          toast.error(HANG_UP_UNAVAILABLE_MESSAGE);
        } else {
          toast.error(message);
        }
      }
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : HANG_UP_FAILED_MESSAGE);
    } finally {
      setPending(false);
    }
  };

  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>
          {/* A disabled button fires no pointer events, so the wrapper carries the tooltip. */}
          <span className={cn("inline-flex shrink-0", disabled && "cursor-not-allowed")}>
            <button
              type="button"
              onClick={() => void hangUp()}
              disabled={disabled}
              aria-describedby={reasonId}
              data-hang-up
              // The "All projects" red (lib/all-projects-tone.ts): solid red, white text and glyph,
              // readable in both themes; --destructive alone went dim on the dark card. Disabled
              // keeps the pill and fades it, so "Hanging up…" is still a white-on-red button.
              className={cn(
                "inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium transition-colors",
                ALL_PROJECTS_TRIGGER_CLASS,
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-destructive/40 focus-visible:ring-offset-2 focus-visible:ring-offset-card",
                "disabled:pointer-events-none disabled:opacity-60",
              )}
            >
              <PhoneOff aria-hidden="true" className="h-3.5 w-3.5" strokeWidth={2.5} />
              Hang up
            </button>
          </span>
        </TooltipTrigger>
        <TooltipContent side="top">{help}</TooltipContent>
      </Tooltip>
      {/* The same reason a sighted reader hovers for, always in the tree for a screen reader. */}
      <span id={reasonId} className="sr-only">
        {help}
      </span>
    </TooltipProvider>
  );
}

/**
 * The card at a telephone call's started entry. `record` is the call as the
 * loaded transcript knows it (TelephonyCallsContext); without one the card
 * shows the call but claims nothing about it being live.
 */
export function TelephoneCallStartedCard({
  start,
  record,
  sessionKey,
}: {
  start: TelephonyCallStart;
  record: TelephonyCallRecord | undefined;
  sessionKey: string;
}) {
  const live = record !== undefined && !record.ended;
  const startedAt = record?.startedAt;
  const statusId = useId();
  const Icon = start.direction === "inbound" ? PhoneIncoming : PhoneOutgoing;
  const description = describeTelephonyCall(start);
  return (
    <div
      role="group"
      aria-labelledby={statusId}
      data-telephone-call="started"
      data-call-id={start.callId}
      data-live={live ? "true" : "false"}
      className={cn(
        "my-2 flex items-center gap-2.5 rounded-lg border border-border bg-card px-3 py-2 text-xs",
        live ? "border-l-4 border-l-brand-icon" : "border-l-2 border-l-border",
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "relative inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full",
          live ? "live-call-pulse bg-[hsl(var(--brand-icon)/0.12)] text-brand-icon" : "bg-muted text-muted-foreground",
        )}
      >
        <Icon className="h-3.5 w-3.5" strokeWidth={2.25} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          {/* One status sentence, stable for the life of the card: a screen
              reader hears it once; the ticking digits beside it are hidden. */}
          <span id={statusId} role="status" className="font-medium text-foreground/90">
            {description}
            {live ? <span className="sr-only">, telephone call in progress</span> : null}
          </span>
          {live ? (
            <span
              aria-hidden="true"
              className="rounded-full bg-[hsl(var(--brand-icon)/0.12)] px-1.5 py-0.5 text-[10px] font-semibold uppercase leading-none tracking-wide text-brand-icon"
            >
              Live
            </span>
          ) : null}
          {live && startedAt !== undefined ? <LiveCallTimer startedAt={startedAt} /> : null}
        </div>
        {start.provider || start.lineId ? (
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-muted-foreground">
            {start.provider ? <span>via {start.provider}</span> : null}
            {start.lineId ? <span>line {start.lineId}</span> : null}
          </div>
        ) : null}
      </div>
      {live ? <HangUpButton sessionKey={sessionKey} /> : null}
    </div>
  );
}

/** The card at a telephone call's ended entry: how long it ran and, when the entry says, how it ended. */
export function TelephoneCallEndedCard({ record }: { record: TelephonyCallRecord }) {
  const duration =
    record.startedAt !== undefined && record.endedAt !== undefined
      ? formatCallDuration(record.endedAt - record.startedAt)
      : null;
  const outcome = describeCallOutcome(record.outcome);
  return (
    <div
      role="status"
      data-telephone-call="ended"
      data-call-id={record.callId}
      className="my-2 flex items-center gap-2.5 rounded-lg border border-border border-l-2 border-l-border bg-card px-3 py-2 text-xs"
    >
      <PhoneOff aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 break-words text-foreground/80">
        <span className="font-medium text-foreground/90">Telephone call ended</span>
        {duration ? (
          <span>
            {" · "}
            <span className="tabular-nums" data-call-duration>{duration}</span>
          </span>
        ) : null}
        {outcome ? <span className="text-muted-foreground">{` · ${outcome}`}</span> : null}
      </div>
    </div>
  );
}
