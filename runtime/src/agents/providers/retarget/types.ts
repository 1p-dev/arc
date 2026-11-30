// providers.retarget (router plan B-7): what a retarget finds and changes.

import { createHash } from "node:crypto";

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
  // 1p.json
  "config-model",
  "config-model-key",
  "config-tool-policy",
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

export type RetargetPlan = {
  from: string;
  to: string;
  /** The target's accounts the moved account references map onto. */
  targetProfiles: string[];
  references: RetargetReference[];
  kept: RetargetKept[];
  /** Models the references name under `from` that the target's catalogue does not list. */
  unmatchedModels: string[];
  /** Why it cannot be applied as it stands (empty when it can). */
  blockers: string[];
  /** Binds an apply to this exact dry run: the same references, from and to. */
  fingerprint: string;
};

export function planFingerprint(plan: Pick<RetargetPlan, "from" | "to" | "targetProfiles" | "references">): string {
  const refs = plan.references
    .map((ref) => [ref.kind, ref.where, ref.before, ref.after])
    .toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return createHash("sha256")
    .update(JSON.stringify([plan.from, plan.to, [...plan.targetProfiles].toSorted(), refs]))
    .digest("hex")
    .slice(0, 32);
}
