import { useEffect, useState } from "react";
import { useGateway } from "@/gateway/hooks";

/**
 * What is saved about an account being on a plan, for the account a key is
 * about to go onto. `none`: there is no such account yet, or nobody answered
 * for it. `unread` (still being read) and `failed` (it can't be): not known, so
 * the screen must not send an answer the person did not give, since it would
 * replace the saved one.
 */
export type SavedPlanAnswer = "on" | "off" | "none" | "unread" | "failed";

/**
 * Whether reconnecting an existing key/token account via `providers.connect` would end a stored free Player One AI
 * trial, as reported on its `onboard.status` row (`withReconnectEndsTrial`). `unknown` when status or the account
 * store could not be read, so the warning never goes silently missing.
 */
export type ReconnectTrialState = "loading" | "none" | "ends" | "ends_if_on_plan" | "unknown";

interface StatusRow {
  id?: unknown;
  profileId?: unknown;
  accountPlan?: unknown;
  accountPlanDeclined?: unknown;
  reconnectEndsTrial?: unknown;
  reconnectEndsTrialIfOnPlan?: unknown;
  reconnectEndsTrialUnknown?: unknown;
}

/**
 * The saved answer on the account's row of an `onboard.status` answer. With no such row a new account has nothing
 * saved, while the answer of one that `exists` isn't known.
 */
export function savedPlanAnswerIn(payload: unknown, profileId: string, exists: boolean): SavedPlanAnswer {
  const rows = (payload as { providers?: unknown } | undefined)?.providers;
  if (!Array.isArray(rows)) return "failed";
  const row = (rows as StatusRow[]).find((entry) => (entry.id ?? entry.profileId) === profileId);
  if (!row) return exists ? "failed" : "none";
  if (row.accountPlanDeclined === true) return "off";
  return row.accountPlan === true ? "on" : "none";
}

/** Whether reconnecting `profileId` ends the free Player One AI, from its `onboard.status` row. */
export function reconnectTrialStateIn(payload: unknown, profileId: string): ReconnectTrialState {
  const rows = (payload as { providers?: unknown } | undefined)?.providers;
  if (!Array.isArray(rows)) return "unknown";
  const row = (rows as StatusRow[]).find((entry) => (entry.id ?? entry.profileId) === profileId);
  if (!row || row.reconnectEndsTrialUnknown === true) return "unknown";
  if (row.reconnectEndsTrial === true) return "ends";
  if (row.reconnectEndsTrialIfOnPlan === true) return "ends_if_on_plan";
  return "none";
}

/**
 * Reads the saved plan answer and reconnect-trial verdict for `profileId` in one `onboard.status` call.
 * Without a `profileId`, reads nothing. `exists`: the account is being connected again.
 */
export function useAccountConnectStatus(
  profileId: string | undefined,
  exists: boolean,
): { savedPlan: SavedPlanAnswer; reconnectTrial: ReconnectTrialState } {
  const gateway = useGateway();
  const [read, setRead] = useState<{
    profileId: string;
    savedPlan: SavedPlanAnswer;
    reconnectTrial: ReconnectTrialState;
  } | null>(null);
  useEffect(() => {
    if (!profileId) return;
    let live = true;
    const keep = (savedPlan: SavedPlanAnswer, reconnectTrial: ReconnectTrialState) => {
      if (!live) return;
      setRead((prev) =>
        prev?.profileId === profileId && prev.savedPlan === savedPlan && prev.reconnectTrial === reconnectTrial
          ? prev
          : { profileId, savedPlan, reconnectTrial },
      );
    };
    void gateway
      .request("onboard.status", {})
      .then((status) => {
        if (!status.ok) {
          keep("failed", exists ? "unknown" : "none");
          return;
        }
        keep(
          savedPlanAnswerIn(status.payload, profileId, exists),
          exists ? reconnectTrialStateIn(status.payload, profileId) : "none",
        );
      })
      .catch(() => keep("failed", exists ? "unknown" : "none"));
    return () => {
      live = false;
    };
  }, [gateway, profileId, exists]);
  return read && read.profileId === profileId
    ? { savedPlan: read.savedPlan, reconnectTrial: read.reconnectTrial }
    : { savedPlan: "unread", reconnectTrial: profileId && exists ? "loading" : "none" };
}

/**
 * Reads the saved answer of `profileId`; without one (the card asks no such question) it reads nothing. `exists`: the
 * account is being connected again.
 */
export function useSavedPlanAnswer(profileId: string | undefined, exists: boolean): SavedPlanAnswer {
  return useAccountConnectStatus(profileId, exists).savedPlan;
}
