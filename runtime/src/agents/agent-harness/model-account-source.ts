/**
 * Whether a person named the account in a harness session's own model (`provider/model@account`). Only then may the
 * session use one kept for a person's pick. The chat's pin says who chose it (`modelInitiatedBy`, absent for a person);
 * a session on its agent's default model takes who set that default (`modelSetBy`). Anything else is no person's.
 */

import type { SessionEntry } from "../../config/sessions/types.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import type { AgentHarnessRow } from "./store.js";

export function personNamedModelAccount(params: {
  model: string;
  entry: Pick<SessionEntry, "modelOverride" | "modelInitiatedBy"> | undefined;
  row: Pick<AgentHarnessRow, "model" | "modelSetBy"> | undefined;
  /** Who picked the model of a session that is starting, whose chat has no pin yet; absent on its agent's default. */
  startPick?: "person" | "other";
}): boolean {
  const account = splitTrailingAuthProfile(params.model).profile;
  if (!account) {
    return false;
  }
  if (params.startPick) {
    return params.startPick === "person";
  }
  const pinned = splitTrailingAuthProfile(params.entry?.modelOverride ?? "").profile;
  if (pinned === account) {
    return params.entry?.modelInitiatedBy === undefined;
  }
  return params.row?.model === params.model && params.row.modelSetBy === "operator";
}
