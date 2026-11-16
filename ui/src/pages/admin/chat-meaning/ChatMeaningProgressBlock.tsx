import type { ReactNode } from "react";
import { ArrowUpRight } from "lucide-react";
import { Link } from "react-router-dom";

import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { useMinuteNow } from "@/hooks/useMinuteNow";
import { formatLocalInstant } from "@/lib/duration";
import { cn } from "@/lib/utils";
import {
  type ChatMeaningProgress,
  embeddedAgo,
  embeddedPercent,
  embeddedPercentLabel,
  timeLeft,
} from "./chat-meaning-progress";

/**
 * The progress block under the switch while Search chats by meaning is on: the bar (embedded of all), the count and
 * the share, and one status line, Embedding with the time left, Up to date with when the last chat was embedded, or
 * Paused with why and what to do. Every word comes from the runtime's status (`chatMeaningProgress`).
 */

const STATE_DOT: Record<Exclude<ChatMeaningProgress["kind"], "off">, string> = {
  embedding: "bg-[hsl(var(--status-running))]",
  "up-to-date": "bg-[hsl(var(--tone-success))]",
  paused: "bg-[hsl(var(--tone-warning))]",
};

const STATE_WORD: Record<Exclude<ChatMeaningProgress["kind"], "off">, string> = {
  embedding: "Embedding",
  "up-to-date": "Up to date",
  paused: "Paused",
};

/** A link drawn as the page's compact button, with a 44px press on a touch screen. */
const ACTION_CLASS = "h-11 gap-1.5 px-3 text-xs sm:h-8";

function StatusLine({ progress, now }: { progress: Exclude<ChatMeaningProgress, { kind: "off" }>; now: number }) {
  let detail: ReactNode = null;
  if (progress.kind === "embedding") {
    const left = timeLeft(progress.units, progress.embedded, progress.ratePerMinute);
    detail = left ? `About ${left} left` : "Working out the time left";
  } else if (progress.kind === "up-to-date") {
    detail =
      progress.units === 0 ? (
        "No chats to embed yet"
      ) : progress.lastEmbeddedAt !== undefined ? (
        <span title={formatLocalInstant(progress.lastEmbeddedAt)}>
          Last chat embedded {embeddedAgo(progress.lastEmbeddedAt, now)}
        </span>
      ) : (
        "Every chat is embedded"
      );
  }
  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm" data-chat-meaning-state={progress.kind}>
      <span className="inline-flex items-center gap-2 font-medium text-foreground">
        <span aria-hidden="true" className={cn("h-2 w-2 rounded-full [corner-shape:round]", STATE_DOT[progress.kind])} />
        <span role="status">{STATE_WORD[progress.kind]}</span>
      </span>
      {detail ? (
        <>
          <span aria-hidden="true" className="text-muted-foreground">
            ·
          </span>
          <span className="text-muted-foreground" data-chat-meaning-detail>
            {detail}
          </span>
        </>
      ) : null}
    </p>
  );
}

/** Why it is paused, in the runtime's words, and what to do about it. */
function PausedHelp({
  progress,
  provider,
  rebuildName,
}: {
  progress: Extract<ChatMeaningProgress, { kind: "paused" }>;
  provider: string | null;
  rebuildName: string | null;
}) {
  const account = provider ? `${provider} on the Accounts page` : "the account on the Accounts page";
  const [why, todo, accounts] =
    progress.why === "cannot-serve"
      ? [
          progress.reason,
          rebuildName
            ? `Searches use words only until it can embed again, or until you rebuild on ${rebuildName} below.`
            : "Searches use words only until it can embed again.",
          true,
        ]
      : progress.why === "failed"
        ? [progress.problem, `It tries again by itself in about a minute. If it keeps failing, check ${account}.`, true]
        : [
            "The chat index is not answering, so nothing can be counted or embedded.",
            "It carries on by itself when the index is back.",
            false,
          ];
  return (
    <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-4" data-chat-meaning-paused={progress.why}>
      <div className="min-w-0 space-y-0.5 text-sm">
        {why ? <p className="break-words text-[hsl(var(--tone-warning-fg))]">{why}</p> : null}
        <p className="text-muted-foreground">{todo}</p>
      </div>
      {accounts ? (
        <Button asChild size="sm" variant="outline" className={ACTION_CLASS}>
          <Link to="/admin/accounts">
            Open Accounts
            <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
          </Link>
        </Button>
      ) : null}
    </div>
  );
}

export function ChatMeaningProgressBlock({
  progress,
  provider,
  rebuildName,
}: {
  progress: Exclude<ChatMeaningProgress, { kind: "off" }>;
  /** The bound model's provider, as the Accounts page names it, for what to do when it fails. */
  provider: string | null;
  /** The model the page offers to rebuild on, when it offers one. */
  rebuildName: string | null;
}) {
  const now = useMinuteNow();
  const counted = progress.units !== undefined && progress.embedded !== undefined;
  const units = progress.units ?? 0;
  const embedded = progress.embedded ?? 0;
  const pace = progress.kind === "embedding" && progress.ratePerMinute ? Math.round(progress.ratePerMinute) : null;
  return (
    <div className="space-y-3" data-chat-meaning-progress>
      <StatusLine progress={progress} now={now} />
      {counted ? (
        <div className="space-y-1.5">
          {/* The shared Progress draws the value but keeps it from Radix's root, so the bar's own aria value is
              given here: the share as the number, and the count as the words a screen reader says. */}
          <Progress
            value={embeddedPercent(units, embedded)}
            aria-label="Chat titles and summaries embedded"
            aria-valuenow={Math.floor(embeddedPercent(units, embedded))}
            aria-valuetext={`${embedded.toLocaleString()} of ${units.toLocaleString()} embedded`}
            // The track is the foreground at a tenth: --muted and --secondary are the card's own tone in dark.
            className={cn(
              "h-2 bg-foreground/10",
              progress.kind === "paused" && "[&>div]:bg-[hsl(var(--tone-warning))]",
            )}
          />
          {/* The share keeps the right end at every width; the count wraps beside it. */}
          <p className="flex items-baseline justify-between gap-3 text-xs text-muted-foreground">
            <span className="min-w-0" data-chat-meaning-count>
              <span className="font-semibold tabular-nums text-foreground">{embedded.toLocaleString()}</span> of{" "}
              <span className="tabular-nums">{units.toLocaleString()}</span> chat titles and summaries embedded
            </span>
            <span className="shrink-0 font-semibold tabular-nums text-foreground" data-chat-meaning-percent>
              {embeddedPercentLabel(units, embedded)}
            </span>
          </p>
          {progress.kind === "embedding" ? (
            <p className="text-xs text-muted-foreground">
              Newest chats first{pace ? `, about ${pace.toLocaleString()} a minute` : ""}.
            </p>
          ) : null}
        </div>
      ) : null}
      {progress.kind === "paused" ? (
        <PausedHelp progress={progress} provider={provider} rebuildName={rebuildName} />
      ) : null}
    </div>
  );
}
