// providers.retarget (router plan B-7): what a retarget finds and changes.

import { createHash } from "node:crypto";
import { type AccountPlace, resolveAccountRoutability } from "../../../canon/account-routability.js";

/**
 * Every kind of reference a retarget moves, one per place that names a
 * provider connection and steers dispatch or billing. The plan lists each
 * reference under its kind; a test holds every kind to a fixture that has it,
 * so a store pass that stops finding one fails.
 */
export const RETARGET_REFERENCE_KINDS = [
  // routing.db
  "routing-list",
  "routing-rule",
  "routing-default",
  "provider-order",
  "harness-pool",
  "chat-route",
  "route-activation",
  "kind-order",
  "model-switch",
  "kind-seed",
  "routing-ignored",
  // 1p.json
  "config-model",
  "config-model-key",
  "config-tool-policy",
  "config-provider",
  // sessions
  "chat-pin",
  "chat-account",
  "chat-last-model",
  "chat-auto-choice",
  "chat-harness-account",
  // harness agents (1p.db agent_harness). A cron job's model is listed under `kept`: the cron service writes its jobs.
  "harness-agent-model",
] as const;

export type RetargetReferenceKind = (typeof RETARGET_REFERENCE_KINDS)[number];

/** One place that names `from`, and what it becomes. `after: null` is a value cleared or an entry dropped. */
export type RetargetReference = {
  kind: RetargetReferenceKind;
  /** The store and key it is in, as a person reads it: `routing rule agent-arc-manager`, `chat agent:main:...`. */
  where: string;
  before: string;
  after: string | null;
};

/** What names `from` and is deliberately left: the connection and its accounts (Remove is a separate step). */
export type RetargetKept = {
  where: string;
  why: string;
};

/** One of the target's accounts, as it bills and where it stands for chat now. */
export type RetargetTargetAccount = {
  profileId: string;
  /** How it bills (canon billing phrase), as the Accounts page says it. */
  billing: string;
  /**
   * Its chat place, as the canon reads it (`chatPlaceOf`): `routable` (used automatically, so failover reaches it) or
   * `not_routable` (only when picked: a pin or a rule's first model still uses it, failover skips it).
   */
  chatPlace: "routable" | "not_routable";
  /** The last step of adding it is still open: its uses that can bill are held. */
  held: boolean;
};

export type RetargetPlan = {
  from: string;
  to: string;
  /** The target's accounts the moved account references map onto. */
  targetProfiles: string[];
  /** The same accounts, each with how it bills and its chat place, so the move's cost is in the plan. */
  targetAccounts: RetargetTargetAccount[];
  /** What the moved references will do on the target that the operator would want to know before applying. */
  warnings: string[];
  references: RetargetReference[];
  kept: RetargetKept[];
  /** Models the references name under `from` that the target's catalogue does not list. */
  unmatchedModels: string[];
  /** Why it cannot be applied as it stands (empty when it can). */
  blockers: string[];
  /** Binds an apply to this exact dry run: the same references, from and to. */
  fingerprint: string;
};

export function planFingerprint(
  plan: Pick<RetargetPlan, "from" | "to" | "targetProfiles" | "targetAccounts" | "references">,
): string {
  const refs = plan.references
    .map((ref) => [ref.kind, ref.where, ref.before, ref.after])
    .toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return createHash("sha256")
    .update(JSON.stringify([plan.from, plan.to, [...plan.targetProfiles].toSorted(), plan.targetAccounts, refs]))
    .digest("hex")
    .slice(0, 32);
}

/** One reference as a comparable key: the apply moves exactly the references the fingerprinted dry run listed. */
export function referenceKey(ref: RetargetReference): string {
  return JSON.stringify([ref.kind, ref.where, ref.before, ref.after]);
}

/**
 * An account's chat place as routing reads it: a stored `not_routable` keeps failover off it; nothing stored is
 * routable, as the canon has it (`resolveAccountRoutability`).
 */
export function chatPlaceOf(place: AccountPlace | undefined): RetargetTargetAccount["chatPlace"] {
  return resolveAccountRoutability({ kind: "chat", place }).routable ? "routable" : "not_routable";
}
