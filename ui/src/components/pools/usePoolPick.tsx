import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import type { AccountPool } from "@/gateway/accountPools";
import { isActivePoolUnreadable, type PoolContext } from "@/gateway/poolContext";
import { CrossPayerPoolDialog, type CrossPayerRequest } from "./CrossPayerPoolDialog";
import {
  POOL_SETTINGS_UNREAD_MESSAGE,
  PROJECT_SETTINGS_UNREAD_MESSAGE,
  appliesToWords,
  isOutsideProject,
  pickTarget,
} from "./pool-chooser-model";

/** What to ask before `poolId` is written, by the rules in `context`; null when it needs no question. */
function crossPayerRequest(
  poolId: string | null,
  context: PoolContext,
  pools: readonly AccountPool[],
  coversChildren: boolean,
): CrossPayerRequest | null {
  const policy = context.projectPoolPolicy;
  const fallback = context.activePool?.inheritedFallback;
  const target = pickTarget(poolId, fallback);
  if (!policy || !target || !isOutsideProject(policy, target.id)) return null;
  const pool = pools.find((entry) => entry.id === target.id);
  return {
    poolName: pool?.name ?? fallback?.name ?? target.id,
    payerSummary: pool?.payerSummary ?? null,
    projectNames: policy.projectName ? [policy.projectName] : [],
    projectAllows: policy.effectiveAllowedPools.map((id) => pools.find((entry) => entry.id === id)?.name ?? id),
    appliesTo: appliesToWords(coversChildren),
  };
}

/** Whether the person has already said yes to exactly this question. */
function sameRequest(asked: CrossPayerRequest, confirmed: CrossPayerRequest | null): boolean {
  return confirmed !== null && JSON.stringify(asked) === JSON.stringify(confirmed);
}

/**
 * One chat pick of a pool, the same everywhere a chat's pool is chosen (the composer chip, Chat settings): a pick that
 * would run the chat on a pool outside its project's allowed pools raises the cross-payer dialog first and writes
 * only on its Use; any other pick writes at once. Clearing the chat's own pool counts too when what it falls back to
 * is outside the project, since that changes who pays as well. Clicking the pool already shown writes it as the
 * operator's choice unless the operator already set it, with the same cross-payer confirmation when outside the
 * project. When the active pool settings are unreadable, a pick writes nothing. When the project's settings are missing,
 * nothing says which pools it allows, so a pick writes nothing either and the person is told why.
 *
 * Right before each write the rules are read again (`readNow`) and decide in place of the ones on screen, which can be
 * from before the chat moved to another project. A yes counts only for the question it answered: when the new rules
 * ask something else, the dialog asks that.
 *
 * The rule (which pools a project allows without asking) is the runtime's, read from `routing.test`'s
 * `projectPoolPolicy`; nothing here recomputes it.
 */
export function usePoolPick(params: {
  /** The chat the pick is for; null for one that has not started. A pick is never written to another chat. */
  chatKey: string | null;
  pools: readonly AccountPool[];
  /** The chat's own pool now; null when it follows the agent, project or Default. */
  value: string | null;
  context: PoolContext;
  /** Whether helpers the chat starts run on the pick too, for the dialog's "Applies to". */
  coversChildren: boolean;
  /**
   * Read the chat's pool facts as they are now; null when they can't be read. Pass null for a chat that has not
   * started: its pick is only kept for the first message, so nothing is written yet.
   */
  readNow: (() => Promise<PoolContext | null>) | null;
  /** Write the pick; true when it took effect. */
  apply: (poolId: string | null) => Promise<boolean>;
  /** Keep the chat's next message back until a pick is settled; false: it was not saved, so the message stays unsent. */
  holdSend?: (settled: Promise<boolean>) => void;
}): { pick: (poolId: string | null) => void; dialog: ReactNode; busy: boolean } {
  const { chatKey, pools, value, context, coversChildren, readNow, apply, holdSend } = params;
  const [pending, setPending] = useState<{
    chatKey: string | null;
    poolId: string | null;
    request: CrossPayerRequest;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const chatKeyRef = useRef(chatKey);
  chatKeyRef.current = chatKey;
  // The newest pick and how it ends; an older one still waiting for its read writes nothing and ends as the newest does.
  const newestRef = useRef(0);
  const newestSettledRef = useRef<Promise<boolean>>(Promise.resolve(true));
  // The chooser is gone, with its chat or alone: a pick still waiting for its read is dropped.
  const leftRef = useRef(false);
  useEffect(() => {
    leftRef.current = false;
    return () => {
      leftRef.current = true;
    };
  }, []);

  /** True once the pick is saved; false when it was refused, failed, was dropped or needs a yes first. */
  const save = useCallback(
    async (poolId: string | null, confirmed: CrossPayerRequest | null): Promise<boolean> => {
      const mine = ++newestRef.current;
      const refuse = (message: string) => {
        toast.error(message);
        setPending(null);
        return false;
      };
      setBusy(true);
      try {
        const now = readNow ? await readNow() : context;
        if (leftRef.current || chatKeyRef.current !== chatKey) return false;
        if (mine !== newestRef.current) return await newestSettledRef.current;
        if (!now || isActivePoolUnreadable(now.activePool)) return refuse(POOL_SETTINGS_UNREAD_MESSAGE);
        if (!now.projectPoolPolicy) return refuse(PROJECT_SETTINGS_UNREAD_MESSAGE);
        const covers = now.sessionPool?.coversChildren ?? coversChildren;
        const request = crossPayerRequest(poolId, now, pools, covers);
        if (request && !sameRequest(request, confirmed)) {
          setPending({ chatKey, poolId, request });
          return false;
        }
        const saved = await apply(poolId);
        if (mine !== newestRef.current) return await newestSettledRef.current;
        setPending(null);
        return saved;
      } finally {
        if (mine === newestRef.current) setBusy(false);
      }
    },
    [apply, chatKey, context, coversChildren, pools, readNow],
  );
  const saveBeforeNextSend = useCallback(
    (poolId: string | null, confirmed: CrossPayerRequest | null) => {
      const settled = save(poolId, confirmed);
      newestSettledRef.current = settled;
      if (holdSend) holdSend(settled);
      else void settled;
    },
    [holdSend, save],
  );

  const pick = useCallback(
    (poolId: string | null) => {
      if (isActivePoolUnreadable(context.activePool)) return;
      const sameOperatorPick =
        poolId === value &&
        (poolId === null ||
          (context.sessionPool?.poolId === poolId && context.sessionPool?.assignedBy === "operator"));
      if (sameOperatorPick) return;
      if (!context.projectPoolPolicy) {
        toast.error(PROJECT_SETTINGS_UNREAD_MESSAGE);
        return;
      }
      saveBeforeNextSend(poolId, null);
    },
    [
      context.activePool,
      context.projectPoolPolicy,
      context.sessionPool?.assignedBy,
      context.sessionPool?.poolId,
      saveBeforeNextSend,
      value,
    ],
  );

  // A question about another chat is not this one's to answer.
  const shown = pending?.chatKey === chatKey ? pending : null;
  const dialog = (
    <CrossPayerPoolDialog
      request={shown?.request ?? null}
      busy={busy}
      onCancel={() => setPending(null)}
      onConfirm={() => {
        if (!shown || isActivePoolUnreadable(context.activePool)) {
          setPending(null);
          return;
        }
        saveBeforeNextSend(shown.poolId, shown.request);
      }}
    />
  );

  return { pick, dialog, busy };
}
