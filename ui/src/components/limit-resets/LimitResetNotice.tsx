import { Check, Loader2, TriangleAlert, X } from "lucide-react";
import type { ReactNode } from "react";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { useGateway } from "@/gateway/hooks";
import { useProviderUsage } from "@/gateway/jobsApi";
import { repeatLimitReset, type UnconfirmedAttempt } from "@/gateway/limitResetAttempts";
import { useMinuteNow } from "@/hooks/useMinuteNow";
import { cn } from "@/lib/utils";
import { refusedWords, unconfirmedWords, usedWords } from "./limit-reset-words";
import { useStandingAttempt } from "./useStandingAttempt";

const NOTICE_BUTTON =
  "inline-flex h-7 items-center rounded-full bg-card px-3 text-xs font-medium text-foreground shadow-surface transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:text-muted-foreground [@media(pointer:coarse)]:min-h-11";

function Line({
  icon,
  tone,
  role,
  children,
}: {
  icon: ReactNode;
  tone: string;
  role: "status" | "alert";
  children: ReactNode;
}) {
  return (
    <div role={role} className="flex items-center gap-2 rounded-lg bg-muted/50 px-3 py-1.5 text-xs">
      {icon}
      <span className={cn("min-w-0 flex-1", tone)}>{children}</span>
    </div>
  );
}

function Unconfirmed({
  attempt,
  profileId,
  providerName,
  now,
  checking,
  onCheck,
}: {
  attempt: UnconfirmedAttempt;
  profileId: string;
  providerName: string;
  now: number;
  checking: boolean;
  onCheck: () => void;
}) {
  const gw = useGateway();
  const canRepeat = attempt.retryUntil !== undefined && now < attempt.retryUntil;
  return (
    <Notice tone="warning" compact role="alert">
      <TriangleAlert aria-hidden="true" />
      <NoticeTitle>Arc couldn't confirm that the reset went through</NoticeTitle>
      <NoticeText>{unconfirmedWords(attempt, providerName, canRepeat)}</NoticeText>
      <NoticeText>
        <span className="flex flex-wrap items-center gap-2 pt-1.5">
          <button
            type="button"
            className={NOTICE_BUTTON}
            disabled={checking}
            aria-busy={checking || undefined}
            onClick={onCheck}
          >
            {checking ? "Checking…" : "Check usage"}
          </button>
          {canRepeat ? (
            <button
              type="button"
              className={NOTICE_BUTTON}
              onClick={() => {
                // The time to repeat may have run out since this was drawn.
                if (!repeatLimitReset(gw, profileId, attempt)) onCheck();
              }}
            >
              Try again
            </button>
          ) : null}
        </span>
      </NoticeText>
    </Notice>
  );
}

/**
 * How the last attempt to use a reset on this account stands, under the window's actions: running, used, not used, or
 * not confirmed. It doesn't depend on a reset being left, since using the last one takes the section away.
 */
export function LimitResetNotice({ profileId, providerName }: { profileId: string; providerName: string }) {
  const { data, refreshing, refetch } = useProviderUsage();
  const now = useMinuteNow();
  const snapshot = data?.providers?.find((provider) => provider.profileId === profileId);
  const attempt = useStandingAttempt(profileId, snapshot, now);
  if (!attempt) return null;
  return (
    <div className="shrink-0 border-t border-border px-5 py-2.5 sm:px-6" data-limit-reset-attempt={attempt.phase}>
      {attempt.phase === "running" ? (
        <Line
          role="status"
          tone="text-muted-foreground"
          icon={
            <Loader2
              aria-hidden="true"
              className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none"
            />
          }
        >
          Using a reset on this account… This can take about a minute.
        </Line>
      ) : attempt.phase === "used" ? (
        <Line
          role="status"
          tone="text-[hsl(var(--tone-success-fg))]"
          icon={<Check aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[hsl(var(--tone-success-fg))]" />}
        >
          {usedWords(attempt)}
        </Line>
      ) : attempt.phase === "refused" ? (
        <Line
          role="alert"
          tone="text-destructive"
          icon={<X aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-destructive" />}
        >
          {refusedWords(attempt, providerName)}
        </Line>
      ) : (
        <Unconfirmed
          attempt={attempt}
          profileId={profileId}
          providerName={providerName}
          now={now}
          checking={refreshing}
          onCheck={refetch}
        />
      )}
    </div>
  );
}
