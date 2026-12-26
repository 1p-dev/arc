import { ExternalLink, RotateCcw } from "lucide-react";
import { useState, type ReactNode } from "react";
import { CHIP_BASE, CHIP_WARN } from "@/components/chat/model-picker/pickerStyles";
import { DETAIL_CARD, DetailSection } from "@/components/provider-detail/DetailSection";
import { useGateway } from "@/gateway/hooks";
import { useProviderUsage } from "@/gateway/jobsApi";
import { startLimitReset, type LimitResetAttempt } from "@/gateway/limitResetAttempts";
import {
  limitResetsReadAt,
  nextReset,
  readLimitResets,
  type LimitReset,
  type LimitResets,
} from "@/gateway/limitResets";
import type { ProviderUsageWindow } from "@/gateway/providerUsage";
import { useMinuteNow } from "@/hooks/useMinuteNow";
import { formatLocalInstant } from "@/lib/duration";
import { safeExternalUrl } from "@/lib/provider-links";
import { cn } from "@/lib/utils";
import {
  expiryWords,
  fullWindowRefill,
  notUsableWords,
  ownSiteLinkWords,
  refillDayStaysWords,
  refillsWords,
  resetName,
  resetsAvailableWords,
  resetsIntro,
  withoutItWords,
} from "./limit-reset-words";
import { UseLimitResetDialog } from "./UseLimitResetDialog";
import { useStandingAttempt } from "./useStandingAttempt";

/** The account window's pill, in its primary look when the reset can be used and its quiet one when it can't. */
const USE_BUTTON =
  "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none [@media(pointer:coarse)]:min-h-11";

/** One reset, or the count of them: its name, then what it refills and when it expires, and its action at the right. */
function ResetRow({
  title,
  reset,
  end,
  children,
}: {
  title: string;
  reset?: LimitReset;
  end?: ReactNode;
  children?: ReactNode;
}) {
  const refills = reset ? refillsWords(reset.refills) : undefined;
  return (
    <div className="flex items-center justify-between gap-3 px-4 py-3" data-limit-reset={reset?.id}>
      <div className="min-w-0">
        <p className="text-sm font-medium text-foreground">{title}</p>
        {reset && reset.left > 1 ? <p className="text-xs text-muted-foreground">{`${reset.left} left`}</p> : null}
        {refills ? <p className="text-xs text-muted-foreground">{refills}</p> : null}
        {reset ? (
          <p
            className="text-xs text-muted-foreground"
            title={reset.expiresAt === undefined ? undefined : formatLocalInstant(reset.expiresAt)}
          >
            {expiryWords(reset)}
          </p>
        ) : null}
        {children}
      </div>
      {end}
    </div>
  );
}

function WhyNot({ reset, providerName, now }: { reset: LimitReset; providerName: string; now: number }) {
  const { lead, text } = notUsableWords(reset, providerName, now);
  return (
    <p className="text-xs text-muted-foreground" data-limit-reset-why={reset.reason ?? "unknown"}>
      {lead ? <span className="font-medium text-foreground">{lead}</span> : null}
      {lead ? " " : null}
      {text}
    </p>
  );
}

/** Where only the provider's own site can use them: how many there are, and the way there. */
function OnTheirSite({
  limitResets,
  providerName,
  now,
}: {
  limitResets: LimitResets;
  providerName: string;
  now: number;
}) {
  const { count, resets } = limitResets;
  const next = nextReset(limitResets);
  const href = safeExternalUrl(limitResets.linkUrl);
  return (
    <>
      <ResetRow title={resetsAvailableWords(count)} reset={count === 1 ? next : undefined} />
      {count > 1 ? resets.map((reset) => <ResetRow key={reset.id} title={resetName(reset)} reset={reset} />) : null}
      <div className="space-y-1 px-4 py-2.5 text-xs text-muted-foreground">
        {/* With no reason given, the provider's own site may still allow it. */}
        {next && !next.usableNow && next.reason ? <WhyNot reset={next} providerName={providerName} now={now} /> : null}
        <p>{`You use ${count === 1 ? "it" : "them"} on ${providerName}'s own site.`}</p>
        {href ? (
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 rounded-sm font-medium text-foreground underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
          >
            {ownSiteLinkWords(href)}
            <ExternalLink aria-hidden="true" className="h-3 w-3 shrink-0" />
          </a>
        ) : null}
      </div>
    </>
  );
}

/** The account's resets one by one, then one line on the next of them: why it can't be used, or what happens without it. */
function ResetList({
  account,
  limitResets,
  windows,
  attempt,
  listReadAt,
  now,
}: {
  account: LimitResetAccount;
  limitResets: LimitResets;
  windows: readonly ProviderUsageWindow[];
  attempt: LimitResetAttempt | undefined;
  listReadAt: number | undefined;
  now: number;
}) {
  const gw = useGateway();
  // The reset the confirm is about, and whether its one press has been made. A repeat is pressed in the notice, which
  // also shows how it goes, so it never brings the confirm back.
  const [asking, setAsking] = useState<{ resetId: string; pressed: boolean } | null>(null);
  const { profileId, providerName, accountName, plan, behindRouter } = account;
  const { count, resets } = limitResets;
  const next = nextReset(limitResets);
  const unlisted = count - resets.reduce((sum, reset) => sum + reset.left, 0);
  const refill = next?.usableNow
    ? fullWindowRefill(
        windows.filter((window) => next.refills.includes(window.label)),
        now,
      )
    : undefined;
  if (!next) return <ResetRow title={resetsAvailableWords(count)} />;

  const running = attempt?.phase === "running";
  const repeating = attempt?.phase === "running" && attempt.repeat === true;
  const unconfirmed = attempt?.phase === "unconfirmed" ? attempt : undefined;
  const firstGoesFirst = resets.length > 1 && next === resets[0] && next.usableNow && !unconfirmed;
  // A reset was used and the list is still the one it was picked from, so it may offer one that is gone.
  const awaitingReading = attempt?.phase === "used" && attempt.listReadAt === listReadAt;
  // An earlier attempt is settled before another starts, and only the reset to use next has the button.
  const canUse = next.usableNow && !running && !unconfirmed && !awaitingReading;
  const confirmOpen = asking?.resetId === next.id && (asking.pressed ? running && !repeating : canUse);
  const endOf = (reset: LimitReset): ReactNode => {
    if (unconfirmed) {
      return reset.id === unconfirmed.resetId ? <span className={cn(CHIP_BASE, CHIP_WARN)}>Not confirmed</span> : null;
    }
    if (reset !== next) return null;
    return (
      <button
        type="button"
        disabled={!canUse}
        onClick={() => setAsking({ resetId: reset.id, pressed: false })}
        className={cn(
          USE_BUTTON,
          canUse ? "bg-primary text-primary-foreground hover:bg-primary/90" : "bg-muted text-muted-foreground",
        )}
      >
        <RotateCcw aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
        Use reset
      </button>
    );
  };
  return (
    <>
      {confirmOpen ? (
        <UseLimitResetDialog
          terms={{
            accountName,
            plan,
            resetLabel: next.label,
            count,
            refills: next.refills.map((label) => ({
              label,
              usedPercent: windows.find((window) => window.label === label)?.usedPercent,
            })),
            expiresAt: next.expiresAt,
            ownRefill: refill,
            behindRouter,
          }}
          refillDayStays={refillDayStaysWords(next, windows, now)}
          using={running}
          now={now}
          onConfirm={() => {
            setAsking({ resetId: next.id, pressed: true });
            startLimitReset(gw, profileId, { resetId: next.id, listReadAt });
          }}
          onClose={() => setAsking(null)}
        />
      ) : null}
      {resets.map((reset) => (
        <ResetRow key={reset.id} title={resetName(reset)} reset={reset} end={endOf(reset)}>
          {/* The next one's reason is the card's last line; another says its own only where it differs. */}
          {!reset.usableNow && reset !== next && (next.usableNow || reset.reason !== next.reason) ? (
            <WhyNot reset={reset} providerName={providerName} now={now} />
          ) : null}
        </ResetRow>
      ))}
      {unlisted > 0 ? (
        <p className="px-4 py-2.5 text-xs text-muted-foreground">
          {`${unlisted} more, with no details from ${providerName}.`}
        </p>
      ) : null}
      {next.usableNow ? null : (
        <div className="px-4 py-2.5">
          <WhyNot reset={next} providerName={providerName} now={now} />
        </div>
      )}
      {firstGoesFirst || (refill && !unconfirmed) ? (
        <p className="px-4 py-2.5 text-xs text-muted-foreground">
          {[
            firstGoesFirst ? "The one that expires first is used first." : undefined,
            refill && !unconfirmed ? withoutItWords(refill, now) : undefined,
          ]
            .filter(Boolean)
            .join(" ")}
        </p>
      ) : null}
    </>
  );
}

type LimitResetAccount = {
  profileId: string;
  /** The service, by its own name. */
  providerName: string;
  /** The account's own name, as the window's title has it. */
  accountName: string;
  /** The service and its plan. */
  plan?: string;
  behindRouter?: boolean;
};

/**
 * The account window's "Limit resets" section, under Usage: the one-off resets the provider gave this account, and
 * the button that uses the next one after a confirm. It reads the usage snapshot the meters above it use, and draws
 * nothing for an account without a reset. How an attempt ended is `LimitResetNotice`, under the window's actions.
 */
export function LimitResetsSection(account: LimitResetAccount) {
  const { profileId, providerName } = account;
  const { data } = useProviderUsage();
  const now = useMinuteNow();
  const snapshot = data?.providers?.find((provider) => provider.profileId === profileId);
  const attempt = useStandingAttempt(profileId, snapshot, now);
  const limitResets = readLimitResets(snapshot?.limitResets, now);
  if (!snapshot || !limitResets) return null;
  return (
    <DetailSection title="Limit resets" description={resetsIntro(limitResets.count, providerName)}>
      <div className={DETAIL_CARD} data-limit-resets={limitResets.use}>
        {limitResets.use === "link" ? (
          <OnTheirSite limitResets={limitResets} providerName={providerName} now={now} />
        ) : (
          <ResetList
            account={{ ...account, behindRouter: account.behindRouter || snapshot.viaRef !== undefined }}
            limitResets={limitResets}
            windows={snapshot.windows}
            attempt={attempt}
            listReadAt={limitResetsReadAt(snapshot.limitResets)}
            now={now}
          />
        )}
      </div>
    </DetailSection>
  );
}
