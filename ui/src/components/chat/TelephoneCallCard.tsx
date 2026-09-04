// The telephone call in a chat, in three pieces. In the scrolling transcript:
// a plain started card at the call's first marker (direction, number,
// provider, line; the ended card's visual family) and the ended card at its
// last (duration and outcome). Above the composer, in the fixed slot the
// compaction banner also uses: the live banner, shown only while a telephone
// call is live on the chat, carrying the same facts plus the live timer, the
// Hang up button and the one-line hint that typed text reaches the caller
// only through the agent's next spoken reply. The caller's words between the
// two cards are CallerEntryBubble rows; the browser call's own marker card is
// untouched (ModeChangeNoticeCard in thread/cards.tsx branches here only for
// a telephony start or a paired telephony end).

import { useId, useState } from "react";
import { PhoneIncoming, PhoneOff, PhoneOutgoing } from "lucide-react";
import { toast } from "sonner";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useGateway } from "@/gateway/hooks";
import { useNow } from "@/hooks/useNow";
import { ALL_PROJECTS_TONE_CLASS } from "@/lib/all-projects-tone";
import { useLiveTelephoneCall } from "@/lib/telephony-call-store";
import {
  describeCallOutcome,
  describeTelephonyCall,
  formatCallDuration,
  type TelephonyCallRecord,
  type TelephonyCallStart,
} from "@/lib/telephony-calls";
import { cn } from "@/lib/utils";

/** The gateway method Lane A added in its step 5 (planning/voice/telephony-bridge-log.md, "Shared names"). */
export const PHONE_LINE_END_METHOD = "phoneLine.end";
export const HANG_UP_UNAVAILABLE_MESSAGE = "Hanging up from the chat is not available on this runtime yet.";
export const HANG_UP_PENDING_MESSAGE = "Hanging up…";
export const HANG_UP_HELP_MESSAGE = "End the telephone call for the caller.";
const HANG_UP_FAILED_MESSAGE = "The call could not be ended.";
/** The banner's subtitle: the operator's typed message does not go to the caller directly
 *  (planning/voice/telephony-bridge.md, "Locked operator decisions"). */
export const LIVE_CALL_HINT =
  "Live telephone call: what you type here goes to the agent, which folds it into its next reply to the caller.";

/** Ticks once a second while mounted; mounted only while the call is live.
 *  Hidden from assistive technology: the banner's status text says the call
 *  is in progress once, and the digits change silently. */
function LiveCallTimer({ startedAt, className }: { startedAt: number; className?: string }) {
  const now = useNow(1000).getTime();
  return (
    <span aria-hidden="true" data-live-call-timer className={cn("font-mono text-[11px] tabular-nums", className)}>
      {formatCallDuration(now - startedAt)}
    </span>
  );
}

/** Sits on the solid red banner, so it is the family's inverse: white pill, the red as text. */
const HANG_UP_BUTTON_CLASS = "bg-white text-red-700 shadow-sm ring-1 ring-white/70 hover:bg-red-50";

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
              // Disabled keeps the pill and fades it, so "Hanging up…" is still a readable button.
              className={cn(
                "inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium transition-colors",
                HANG_UP_BUTTON_CLASS,
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-red-700",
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

function callMeta(start: Pick<TelephonyCallStart, "provider" | "lineId">): string[] {
  const parts: string[] = [];
  if (start.provider) parts.push(`via ${start.provider}`);
  if (start.lineId) parts.push(`line ${start.lineId}`);
  return parts;
}

/**
 * The transcript card at a telephone call's started entry: the facts of the
 * call in the ended card's visual family. Live state lives on the banner
 * above the composer, never here, so an old started marker never claims a call
 * is still going.
 */
export function TelephoneCallStartedCard({ start }: { start: TelephonyCallStart }) {
  const Icon = start.direction === "inbound" ? PhoneIncoming : PhoneOutgoing;
  return (
    <div
      role="status"
      data-telephone-call="started"
      data-call-id={start.callId}
      className="my-2 flex items-center gap-2.5 rounded-lg border border-border border-l-2 border-l-border bg-card px-3 py-2 text-xs"
    >
      <Icon aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" strokeWidth={2.25} />
      <div className="min-w-0 break-words text-foreground/80">
        <span className="font-medium text-foreground/90">Telephone call started</span>
        <span>{` · ${describeTelephonyCall(start)}`}</span>
        {callMeta(start).map((part) => (
          <span key={part} className="text-muted-foreground">{` · ${part}`}</span>
        ))}
      </div>
    </div>
  );
}

/** The card at a telephone call's ended entry: how long it ran and, when the entry says, how it ended. */
export function TelephoneCallEndedCard({ record }: { record: TelephonyCallRecord }) {
  const duration =
    record.startedAt !== undefined && record.endedAt !== undefined
      ? formatCallDuration(record.endedAt - record.startedAt)
      : null;
  const outcome = describeCallOutcome(record.outcome, record.reason);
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

/**
 * The fixed banner above the composer while a telephone call is live on this
 * chat, in the "All projects" red (lib/all-projects-tone.ts): the call's
 * facts, the live timer, Hang up, and the hint as its subtitle. Reads the
 * session-keyed store the open chat's transcript feeds. The polite status
 * region is always in the tree and only its content comes and goes, so a
 * screen reader hears the change rather than a freshly mounted live region
 * it may never announce; while idle it is sr-only and takes no flow space.
 */
export function LiveTelephoneCallBanner({ sessionKey, className }: { sessionKey?: string; className?: string }) {
  const live = useLiveTelephoneCall(sessionKey);
  const start = live && live.direction ? (live as TelephonyCallStart) : null;
  const Icon = start?.direction === "outbound" ? PhoneOutgoing : PhoneIncoming;
  return (
    <div
      role="status"
      aria-live="polite"
      data-live-call-banner={start ? "true" : "false"}
      className={start ? cn("mx-auto w-full px-3 pb-1", className) : "sr-only"}
    >
      {start ? (
        <div
          data-call-id={start.callId}
          className={cn("flex items-center gap-3 rounded-2xl px-3.5 py-2.5 text-xs", ALL_PROJECTS_TONE_CLASS)}
        >
          <span aria-hidden="true" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-white/15">
            <Icon className="h-4 w-4" strokeWidth={2.25} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              {/* One stable sentence for a screen reader; the ticking digits beside it are hidden. */}
              <span className="text-sm font-medium">
                {describeTelephonyCall(start)}
                <span className="sr-only">, telephone call in progress</span>
              </span>
              {live?.startedAt !== undefined ? <LiveCallTimer startedAt={live.startedAt} className="text-white/85" /> : null}
              {callMeta(start).map((part) => (
                <span key={part} className="text-[11px] text-white/80">
                  {part}
                </span>
              ))}
            </div>
            <div className="mt-0.5 text-[11px] leading-snug text-white/90">{LIVE_CALL_HINT}</div>
          </div>
          <HangUpButton sessionKey={sessionKey ?? ""} />
        </div>
      ) : null}
    </div>
  );
}
