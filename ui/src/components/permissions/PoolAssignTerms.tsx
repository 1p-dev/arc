import { AlertTriangle } from "lucide-react";
import type { ReactNode } from "react";
import { PoolPayerFacts } from "@/components/pools/PoolPayerFacts";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";
import {
  formatPoolAssignAllowedHarnesses,
  poolAssignAllowedNames,
  poolAssignAppliesTo,
  poolAssignHarnessSignInDiff,
  type PoolAssignAddedSignInSummary,
  type PoolAssignChange,
} from "./pool-assign-change";
import { isPoolLifecycleKind, poolLifecycleRows } from "./pool-lifecycle-change";

function TermsRow({ term, testId, children }: { term: string; testId: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 py-1 text-sm sm:grid-cols-[8rem_minmax(0,1fr)]">
      <dt className="text-muted-foreground">{term}</dt>
      <dd data-pool-fact={testId} className="min-w-0 break-words text-foreground">
        {children}
      </dd>
    </div>
  );
}

function AddedSignInItem({
  profileId,
  detail,
}: {
  profileId: string;
  detail: PoolAssignAddedSignInSummary | undefined;
}) {
  if (!detail) {
    return (
      <li data-pool-assign-added-signin={profileId} className="text-sm text-foreground">
        {profileId}
      </li>
    );
  }

  const homeWords = detail.home ? `~/${detail.home}` : "default home";
  const placeParts = [
    detail.harnessName,
    detail.computerName,
    homeWords,
    detail.account ? `account ${detail.account}` : null,
  ].filter((part): part is string => Boolean(part));

  return (
    <li data-pool-assign-added-signin={detail.profileId} className="space-y-0.5">
      {detail.displayName ? <p className="text-sm font-medium text-foreground">{detail.displayName}</p> : null}
      <p className={detail.displayName ? "text-xs text-muted-foreground" : "text-sm text-foreground"}>
        {placeParts.join(" · ")}
      </p>
      {detail.otherPools && detail.otherPools.length > 0 ? (
        <p className="text-xs text-muted-foreground" data-pool-assign-other-pools>
          Also in: {detail.otherPools.join(", ")}
        </p>
      ) : null}
      {detail.usedByProjects && detail.usedByProjects.length > 0 ? (
        <p className="text-xs text-muted-foreground" data-pool-assign-used-by-projects>
          Used by agents in: {detail.usedByProjects.join(", ")}
        </p>
      ) : (
        <p className="text-xs text-muted-foreground">No agent uses this sign-in yet.</p>
      )}
    </li>
  );
}

function HarnessSignInsTerms({ change }: { change: PoolAssignChange }) {
  const { addedIds, removedIds, reordered, clearingAll } = poolAssignHarnessSignInDiff(change);
  const addedById = new Map((change.addedHarnessSignIns ?? []).map((entry) => [entry.profileId, entry]));
  // List only the sign-ins actually being added, never the whole after-list.
  const nextSet = new Set(change.harnessSignInRefs ?? []);
  const orderedAddedIds =
    change.previousHarnessSignInRefs !== undefined
      ? addedIds
      : change.addedHarnessSignIns && change.addedHarnessSignIns.length > 0
        ? change.addedHarnessSignIns.map((entry) => entry.profileId).filter((profileId) => nextSet.has(profileId))
        : addedIds;
  const crossProjectWarnings = orderedAddedIds
    .map((profileId) => addedById.get(profileId))
    .filter((entry): entry is PoolAssignAddedSignInSummary & { otherProjectsWarning: string[] } =>
      Boolean(entry?.otherProjectsWarning && entry.otherProjectsWarning.length > 0),
    );

  return (
    <div className="mt-1.5 space-y-2" data-pool-assign-terms="harness-sign-ins">
      {crossProjectWarnings.map((entry) => {
        const label =
          entry.displayName || `${entry.harnessName} on ${entry.computerName}${entry.home ? ` (~/${entry.home})` : ""}`;
        return (
          <Notice
            key={entry.profileId}
            tone="warning"
            accent
            className="bg-[color-mix(in_srgb,hsl(var(--status-warn))_10%,hsl(var(--background)))] [--notice-shadow:0_0_0_0_transparent] dark:bg-[color-mix(in_srgb,hsl(var(--status-warn))_14%,hsl(var(--background)))]"
            data-pool-assign-other-projects-warning={entry.profileId}
          >
            <AlertTriangle aria-hidden="true" />
            <NoticeTitle>Used by agents in another project</NoticeTitle>
            <NoticeText>
              {crossProjectWarnings.length > 1 ? `${label} is used` : "Used"} by agents in:{" "}
              {entry.otherProjectsWarning.join(", ")}. Approving lets {change.poolName} use this sign-in too.
            </NoticeText>
          </Notice>
        );
      })}

      <dl data-pool-payer-facts className="rounded-xl bg-muted px-3.5 py-2 dark:bg-background">
        <TermsRow term="Account pool" testId="pool">
          {change.poolName}
        </TermsRow>
        <TermsRow term="Paid by" testId="payer">
          {change.payerSummary}
        </TermsRow>
        {change.poolServesNoProject ? (
          <TermsRow term="Projects" testId="serves-no-project">
            <span data-pool-assign-serves-no-project>This pool serves no project.</span>
          </TermsRow>
        ) : null}
        {change.previousHarnessSignInRefsInvalid ? (
          <TermsRow term="Previous" testId="previous-invalid">
            Stored sign-in references could not be read before this change.
          </TermsRow>
        ) : null}
        {orderedAddedIds.length > 0 ? (
          <TermsRow term="Adding" testId="added-sign-ins">
            <ul className="space-y-2">
              {orderedAddedIds.map((profileId) => (
                <AddedSignInItem key={profileId} profileId={profileId} detail={addedById.get(profileId)} />
              ))}
            </ul>
          </TermsRow>
        ) : null}
        {removedIds.length > 0 ? (
          <TermsRow term="Removing" testId="removed-sign-ins">
            <ul className="space-y-1">
              {removedIds.map((profileId) => (
                <li key={profileId} data-pool-assign-removed-signin={profileId}>
                  {change.removedHarnessSignInLabels?.[profileId] ?? profileId}
                </li>
              ))}
            </ul>
            <p className="mt-1 text-xs text-muted-foreground">Computers stay signed in.</p>
          </TermsRow>
        ) : null}
        {orderedAddedIds.length === 0 && removedIds.length === 0 ? (
          <TermsRow term="Change" testId="sign-in-change">
            {clearingAll
              ? "Clear all harness sign-in references (computers stay signed in)."
              : reordered
                ? "Reorder harness sign-in references."
                : "Keep harness sign-in references unchanged."}
          </TermsRow>
        ) : null}
      </dl>
    </div>
  );
}

function AllowedHarnessesTerms({ change }: { change: PoolAssignChange }) {
  const showPrevious = change.previousAllowedHarnessesInvalid === true || change.previousAllowedHarnesses !== undefined;
  const previousWords = showPrevious
    ? formatPoolAssignAllowedHarnesses(change.previousAllowedHarnesses, change.previousAllowedHarnessesInvalid)
    : undefined;
  const nextWords = formatPoolAssignAllowedHarnesses(change.allowedHarnesses);

  return (
    <div className="mt-1.5 space-y-1.5" data-pool-assign-terms="allowed-harnesses">
      <dl data-pool-payer-facts className="rounded-xl bg-muted px-3.5 py-2 dark:bg-background">
        <TermsRow term="Account pool" testId="pool">
          {change.poolName}
        </TermsRow>
        <TermsRow term="Paid by" testId="payer">
          {change.payerSummary}
        </TermsRow>
        {showPrevious && previousWords ? (
          <TermsRow term="Before" testId="previous-allowed-harnesses">
            {previousWords}
          </TermsRow>
        ) : null}
        <TermsRow term="After" testId="new-allowed-harnesses">
          {nextWords}
        </TermsRow>
      </dl>
      {change.previousAllowedHarnessesInvalid ? (
        <p className="text-xs text-muted-foreground" data-pool-assign-allowed-widening>
          Approving will widen which harnesses account pool {change.poolName} may run on from none allowed (invalid
          stored value) to {change.allowedHarnesses ? nextWords : "all compatible"}.
        </p>
      ) : null}
    </div>
  );
}

/** Creating, updating or deleting a pool, or unassigning an agent's own: everything approval writes, one row each. */
function PoolLifecycleTerms({ change }: { change: PoolAssignChange }) {
  return (
    <div className="mt-1.5" data-pool-assign-terms={change.targetKind}>
      <dl data-pool-payer-facts className="rounded-xl bg-muted px-3.5 py-2 dark:bg-background">
        <TermsRow term="Account pool" testId="pool">
          {change.poolName}
        </TermsRow>
        <TermsRow term={change.targetKind === "agent-unassign" ? "Paid by now" : "Paid by"} testId="payer">
          {change.payerSummary}
        </TermsRow>
        {poolLifecycleRows(change).map((row) => (
          <TermsRow key={row.id} term={row.term} testId={row.id}>
            {row.lines.length === 1 ? (
              row.lines[0]
            ) : (
              <ul className="space-y-1">
                {row.lines.map((text) => (
                  <li key={text}>{text}</li>
                ))}
              </ul>
            )}
          </TermsRow>
        ))}
      </dl>
    </div>
  );
}

/**
 * The terms on a `pool-assign` card: for standard pool assignments, `PoolPayerFacts`
 * matches the operator's cross-payer dialog; for `harness-sign-ins` and `allowed-harnesses`,
 * renders the full sign-in details (with standout cross-project warnings and no "owner"/"belongs to"
 * wording) or previous/new allowed harnesses list ("All compatible" for null).
 */
export function PoolAssignTerms({ change }: { change: PoolAssignChange }) {
  if (change.targetKind === "harness-sign-ins") {
    return <HarnessSignInsTerms change={change} />;
  }
  if (change.targetKind === "allowed-harnesses") {
    return <AllowedHarnessesTerms change={change} />;
  }
  if (isPoolLifecycleKind(change.targetKind)) {
    return <PoolLifecycleTerms change={change} />;
  }
  return (
    <div className="mt-1.5" data-pool-assign-terms>
      <PoolPayerFacts
        poolName={change.poolName}
        payerSummary={change.payerSummary}
        projectAllows={poolAssignAllowedNames(change)}
        appliesTo={poolAssignAppliesTo(change)}
        className="px-3 py-1.5"
      />
    </div>
  );
}
