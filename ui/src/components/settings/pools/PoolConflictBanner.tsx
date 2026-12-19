import { AlertTriangle, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";
import type { AccountPool } from "@/gateway/accountPools";
import {
  describeAttemptedEdit,
  describePoolChanges,
  planRedoOnFreshPool,
  type PoolConflictFormatContext,
  type PoolConflictState,
} from "./poolConflict";

/**
 * Shown at the top of the pool editor when `pool.revision === null`, meaning
 * the runtime found unreadable or invalid stored values on this pool. Offers
 * no save controls so nothing can overwrite corrupted data.
 */
export function PoolUnreadableRevisionNotice({
  pool,
  busy = false,
  onReload,
}: {
  pool: AccountPool;
  busy?: boolean;
  onReload?: () => Promise<void> | void;
}) {
  return (
    <Notice tone="danger" accent role="alert" data-pool-unreadable-revision={pool.id}>
      <AlertTriangle aria-hidden="true" />
      <NoticeTitle>{pool.name} needs repair before saving</NoticeTitle>
      <NoticeText className="space-y-2">
        <p className="text-xs">
          Some saved settings for this pool could not be read, so saving is paused to avoid overwriting them. Reload the
          pool or repair the stored settings before making changes.
        </p>
        {onReload ? (
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => void onReload()}
              data-pool-unreadable-reload
              className="h-8 gap-1.5 px-3 text-xs [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11"
            >
              <RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              Reload
            </Button>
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
  formatContext,
  busy = false,
  onRedo,
  onDismiss,
}: {
  conflict: PoolConflictState;
  formatContext: PoolConflictFormatContext;
  busy?: boolean;
  onRedo: () => Promise<void> | void;
  onDismiss: () => void;
}) {
  const changes = describePoolChanges(conflict.beforePool, conflict.freshPool, formatContext);
  const attemptedText = describeAttemptedEdit(conflict.attempt, conflict.freshPool.name, formatContext);
  const redoPlan = planRedoOnFreshPool(conflict.freshPool, conflict.attempt);

  return (
    <Notice tone="warning" accent role="alert" data-pool-conflict-banner={conflict.poolId}>
      <AlertTriangle aria-hidden="true" />
      <NoticeTitle>Someone else changed {conflict.freshPool.name} before your change saved</NoticeTitle>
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

        <p className="text-xs text-foreground" data-pool-conflict-attempt>
          <span className="font-medium">Your change:</span> {attemptedText}
        </p>

        {!redoPlan.canRedo ? (
          <p className="text-xs text-muted-foreground" data-pool-conflict-redo-blocked>
            {redoPlan.reason}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          {redoPlan.canRedo ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => void onRedo()}
              data-pool-conflict-redo
              className="h-8 px-3 text-xs [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11"
            >
              {busy ? "Saving…" : "Redo my change"}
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
