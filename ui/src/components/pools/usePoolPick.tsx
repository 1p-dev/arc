import { useCallback, useState, type ReactNode } from "react";
import type { AccountPool } from "@/gateway/accountPools";
import { isActivePoolUnreadable, type PoolContext } from "@/gateway/poolContext";
import { CrossPayerPoolDialog, type CrossPayerRequest } from "./CrossPayerPoolDialog";
import { appliesToWords, isOutsideProject, pickTarget } from "./pool-chooser-model";

/**
 * One chat pick of a pool, the same everywhere a chat's pool is chosen (the composer chip, Chat settings): a pick that
 * would run the chat on a pool outside its project's allowed pools raises the cross-payer dialog first and writes
 * only on its Use; any other pick writes at once. Clearing the chat's own pool counts too when what it falls back to
 * is outside the project, since that changes who pays as well. Clicking the pool already shown writes it as the
 * operator's choice unless the operator already set it, with the same cross-payer confirmation when outside the
 * project. When the active pool settings are unreadable, a pick writes nothing.
 *
 * The rule (which pools a project allows without asking) is the runtime's, read from `routing.test`'s
 * `projectPoolPolicy`; nothing here recomputes it.
 */
export function usePoolPick(params: {
  pools: readonly AccountPool[];
  /** The chat's own pool now; null when it follows the agent, project or Default. */
  value: string | null;
  context: PoolContext;
  /** Whether helpers the chat starts run on the pick too, for the dialog's "Applies to". */
  coversChildren: boolean;
  /** Write the pick; true when it took effect. */
  apply: (poolId: string | null) => Promise<boolean>;
}): { pick: (poolId: string | null) => void; dialog: ReactNode; busy: boolean } {
  const { pools, value, context, coversChildren, apply } = params;
  const [pending, setPending] = useState<{ poolId: string | null; request: CrossPayerRequest } | null>(null);
  const [busy, setBusy] = useState(false);

  const pick = useCallback(
    (poolId: string | null) => {
      if (isActivePoolUnreadable(context.activePool)) return;
      const sameOperatorPick =
        poolId === value &&
        (poolId === null ||
          (context.sessionPool?.poolId === poolId && context.sessionPool?.assignedBy === "operator"));
      if (sameOperatorPick) return;
      const policy = context.projectPoolPolicy;
      const target = pickTarget(poolId, context.activePool?.inheritedFallback);
      if (target && isOutsideProject(policy, target.id)) {
        const pool = pools.find((entry) => entry.id === target.id);
        const names = (policy?.effectiveAllowedPools ?? []).map(
          (id) => pools.find((entry) => entry.id === id)?.name ?? id,
        );
        setPending({
          poolId,
          request: {
            poolName: pool?.name ?? context.activePool?.inheritedFallback?.name ?? target.id,
            payerSummary: pool?.payerSummary ?? null,
            projectNames: policy?.projectName ? [policy.projectName] : [],
            projectAllows: names,
            appliesTo: appliesToWords(coversChildren),
          },
        });
        return;
      }
      void apply(poolId);
    },
    [
      apply,
      context.activePool,
      context.projectPoolPolicy,
      context.sessionPool?.assignedBy,
      context.sessionPool?.poolId,
      coversChildren,
      pools,
      value,
    ],
  );

  const dialog = (
    <CrossPayerPoolDialog
      request={pending?.request ?? null}
      busy={busy}
      onCancel={() => setPending(null)}
      onConfirm={() => {
        if (!pending || isActivePoolUnreadable(context.activePool)) {
          setPending(null);
          return;
        }
        setBusy(true);
        void apply(pending.poolId).finally(() => {
          setBusy(false);
          setPending(null);
        });
      }}
    />
  );

  return { pick, dialog, busy };
}
