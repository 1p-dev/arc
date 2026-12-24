import { AlertTriangle, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";
import type { AccountPool } from "@/gateway/accountPools";
import {
  conflictAttempts,
  describeAttemptedEdit,
  describePoolChanges,
  evaluateConflictRedo,
  planNullRevisionRepair,
  type PoolConflictFormatContext,
  type PoolConflictState,
} from "./poolConflict";

/**
 * Shown at the top of the pool editor when `pool.revision === null`, meaning
 * the runtime found unreadable or invalid stored values on this pool. Keeps
 * Reload and offers one targeted repair button chosen by what the row reports
 * as broken, without offering normal saves.
 */
export function PoolUnreadableRevisionNotice({
  pool,
  busy = false,
  formatContext,
  errorMessage,
  onRepair,
  onReload,
}: {
  pool: AccountPool;
  busy?: boolean;
  formatContext?: Partial<PoolConflictFormatContext>;
  errorMessage?: string | null;
  onRepair?: () => Promise<void> | void;
  onReload?: () => Promise<void> | void;
}) {
  const plan = planNullRevisionRepair(pool, formatContext);

  return (
    <Notice tone="danger" accent role="alert" data-pool-unreadable-revision={pool.id} data-pool-repair-kind={plan.kind}>
      <AlertTriangle aria-hidden="true" />
      <NoticeTitle>{pool.name} needs repair before saving</NoticeTitle>
      <NoticeText className="space-y-2">
        <p className="text-xs">{plan.description}</p>
        {plan.reason ? (
          <p className="text-xs text-muted-foreground" data-pool-unreadable-reason>
            {plan.reason}
          </p>
        ) : null}
        {plan.kind === "harness-sign-ins" && plan.readableSignIns && plan.readableSignIns.length > 0 ? (
          <div className="space-y-1 text-xs" data-pool-unreadable-readable-signins>
            <p className="font-medium text-foreground">
              Readable sign-ins that will be saved in {pool.name}:
            </p>
            <ul className="list-disc space-y-0.5 pl-4">
              {plan.readableSignIns.map((entry) => (
                <li key={entry.profileId}>{entry.label}</li>
              ))}
            </ul>
          </div>
        ) : null}
        {plan.kind === "legacy-columns" ? (
          <div className="space-y-1.5 text-xs" data-pool-unreadable-legacy-summary>
            {plan.writtenAccounts && plan.writtenAccounts.length > 0 ? (
              <div className="space-y-0.5" data-pool-unreadable-written-accounts>
                <p className="font-medium text-foreground">Accounts that will be saved (in order):</p>
                <ol className="list-decimal space-y-0.5 pl-4">
                  {plan.writtenAccounts.map((account) => (
                    <li key={account.id}>{account.label}</li>
                  ))}
                </ol>
              </div>
            ) : (
              <p className="font-medium text-foreground" data-pool-unreadable-empty-accounts>
                This pool has no accounts in effect. We suggest adding accounts before saving.
              </p>
            )}
            {plan.writtenSettings ? (
              <p className="text-muted-foreground" data-pool-unreadable-written-settings>
                <span className="font-medium text-foreground">Settings that will be saved:</span> Routing:{" "}
                {plan.writtenSettings.strategy} · Placement: {plan.writtenSettings.placement} ·{" "}
                {plan.writtenSettings.disabledKinds.length > 0
                  ? `Turned off: ${plan.writtenSettings.disabledKinds.join(", ")}`
                  : "All capabilities on"}
                .
              </p>
            ) : null}
          </div>
        ) : null}
        {errorMessage ? (
          <p role="alert" className="text-xs font-medium text-destructive" data-pool-unreadable-error>
            {errorMessage}
          </p>
        ) : null}
        {onRepair || onReload ? (
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            {onRepair ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => void onRepair()}
                data-pool-unreadable-repair={plan.kind}
                className="h-8 px-3 text-xs [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11"
              >
                {busy ? "Repairing…" : plan.buttonLabel}
              </Button>
            ) : null}
            {onReload ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => void onReload()}
                data-pool-unreadable-reload
                className="h-8 gap-1.5 px-3 text-xs [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11"
              >
                <RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                Reload
              </Button>
            ) : null}
          </div>
        ) : null}
      </NoticeText>
    </Notice>
  );
}

/**
 * Inline conflict notice shown when `pools.update` refuses a stale save with
 * `pool_conflict`. Shows what changed in the fresh row already loaded below,
 * keeps the person's attempted change visible, and lets them redo it in one
 * click (or keep the latest settings). Never retries automatically.
 */
export function PoolConflictBanner({
  conflict,
  currentPool,
  formatContext,
  busy = false,
  redoDisabled = false,
  onRedo,
  onDismiss,
}: {
  conflict: PoolConflictState;
  currentPool?: AccountPool;
  formatContext: PoolConflictFormatContext;
  busy?: boolean;
  redoDisabled?: boolean;
  onRedo: () => Promise<void> | void;
  onDismiss: () => void;
}) {
  const basePool = currentPool ?? conflict.freshPool;
  const changes = describePoolChanges(conflict.beforePool, conflict.freshPool, formatContext);
  const attempts = conflictAttempts(conflict);
  const attemptLines = attempts.map((attempt) =>
    describeAttemptedEdit(attempt, basePool.name, formatContext),
  );
  const evaluation = evaluateConflictRedo(basePool, attempts);
  const multiple = attemptLines.length > 1;
  const canRedo = evaluation.applicableCount > 0;
  const blockedMessages =
    evaluation.blockedReasons.length > 0
      ? evaluation.blockedReasons
      : !canRedo
        ? evaluation.alreadyDoneReasons
        : [];

  return (
    <Notice tone="warning" accent role="alert" data-pool-conflict-banner={conflict.poolId}>
      <AlertTriangle aria-hidden="true" />
      <NoticeTitle>
        Someone else changed {conflict.freshPool.name} before your {multiple ? "changes" : "change"} saved
      </NoticeTitle>
      <NoticeText className="space-y-2">
        {changes.length > 0 ? (
          <ul className="list-disc space-y-0.5 pl-4 text-xs" data-pool-conflict-changes>
            {changes.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        ) : (
          <p className="text-xs" data-pool-conflict-changes>
            The latest settings for {conflict.freshPool.name} are now shown below.
          </p>
        )}

        {multiple ? (
          <div className="space-y-1 text-xs text-foreground" data-pool-conflict-attempt>
            <p className="font-medium">Your unsaved changes:</p>
            <ul className="list-disc space-y-0.5 pl-4">
              {attemptLines.map((line, index) => (
                <li key={`${index}-${line}`}>{line}</li>
              ))}
            </ul>
          </div>
        ) : (
          <p className="text-xs text-foreground" data-pool-conflict-attempt>
            <span className="font-medium">Your change:</span> {attemptLines[0]}
          </p>
        )}

        {blockedMessages.length > 0 ? (
          <p className="text-xs text-muted-foreground" data-pool-conflict-redo-blocked>
            {blockedMessages.join(" ")}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          {canRedo ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy || redoDisabled}
              onClick={() => void onRedo()}
              data-pool-conflict-redo
              className="h-8 px-3 text-xs [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11"
            >
              {busy ? "Saving…" : multiple ? "Redo my changes" : "Redo my change"}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={onDismiss}
            data-pool-conflict-dismiss
            className="h-8 px-3 text-xs [@media(pointer:coarse)]:min-h-11"
          >
            Keep latest
          </Button>
        </div>
      </NoticeText>
    </Notice>
  );
}
