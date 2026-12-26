import type { AccountKind } from "@/lib/accountKind";
import type { GatewayClient } from "./client";

/**
 * Permission requests: an agent asks the operator for more access, for itself
 * or for another agent (a sandboxed agent's owner asks on its behalf), and the
 * operator answers on a card (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md,
 * section 9). An agent can also ask to change one of the instance's model
 * defaults (`model-default`, raised by the models tool). Approving applies the
 * whole change at once; saying no changes nothing. Both gateway methods are admin-scoped: no agent tool reaches them.
 */

export type PermissionRequestDecision = "approve" | "deny";

export type PermissionRequestChange =
  | { kind: "mode"; mode: string }
  | { kind: "tools"; group?: string; profile?: string; allow: string[]; deny: string[] }
  | { kind: "workspaces"; share: string[]; unshare: string[] }
  | { kind: "sandbox-admin"; enabled: boolean }
  | {
      /** One of the instance's model defaults (runtime canon/permission-requests.ts); it has no target agent. */
      kind: "model-default";
      setting: string;
      provider: string;
      model: string;
      label: string;
      effort?: string;
      /** The kind of account the job would run on, as the runtime's resolver found it. */
      accountKind?: AccountKind;
    }
  | {
      /**
       * An agent asks to pin itself, or what it starts, to a model kept out of
       * automatic use (runtime canon/permission-requests.ts). Instance-wide, like
       * a model default: no target agent. Approving lets it pin the model once,
       * in the next 30 minutes.
       */
      kind: "model-pin";
      provider: string;
      model: string;
      label: string;
      /** The kind of account the pin would run on, so an API key is never approved unseen. */
      accountKind?: AccountKind;
    }
  | {
      /**
       * A shared instruction file's whole new text (runtime canon/permission-requests-instructions.ts): ALL-AGENTS.md
       * (`site`), HARNESS-AGENTS.md (`harness`) or a project's PROJECT-AGENTS.md (`project`). Instance-wide: no
       * target agent. Approving writes exactly `content`, once, only while the file is still `expectedRevision`.
       */
      kind: "instructions-edit";
      scope: "site" | "harness" | "project";
      projectId?: string;
      projectName?: string;
      content: string;
      expectedRevision: string | null;
    }
  | {
      /**
       * A share the agent asks to widen (private-repo/1p/plans/shared-documents/ D7; the canon's
       * `ShareRequestChange`, files-and-wake's). The card reads it through
       * `components/sharing/share-permission-change.tsx`, never this type.
       */
      kind: "share";
      action: string;
      [field: string]: unknown;
    }
  | {
      /**
       * Per-agent `outsideRelayTargets` (runtime canon/permission-requests-outside-relay.ts):
       * canonical `agent:<id>:subagent:<id>` sessions that outside turns on the target agent
       * may message across the outside team-chat fence, or `null` to clear the override.
       */
      kind: "outside-relay-targets";
      targets: string[] | null;
      expectedPrevious: string[] | null;
      inheritedDefaults?: string[];
    }
  | {
      /**
       * Per-agent `trustedRelayHooks` (runtime canon/permission-requests-outside-relay.ts):
       * webhook endpoint IDs (`whk_...`) or `hooks.mappings` IDs whose relays wake an
       * approved operator relay target with its own rights, or `null` to clear.
       */
      kind: "trusted-relay-hooks";
      hooks: string[] | null;
      expectedPrevious: string[] | null;
      hookLabels?: Record<string, string>;
    };

/**
 * The instance defaults a `model-default` request changes, named as the admin
 * model pages name them (the runtime's MODEL_DEFAULT_SETTINGS, in the canon).
 */
export const MODEL_DEFAULT_SETTING_LABELS: Readonly<Record<string, string>> = {
  "image-generation": "Image generation",
  "image-description": "Image understanding",
  "video-description": "Video understanding",
  transcription: "Transcription",
  "web-search": "Web search",
  embedding: "Memory search",
  speech: "Speech",
  narration: "Narration",
  "realtime-transcription": "Live-call transcription",
  "realtime-voice": "Realtime calls",
  judgement: "Decision models",
  cheap: "Cheap model for background jobs",
  fast: "Fast model for background jobs",
  // Not a model default: a chat route that puts a model billing per use ahead of the plan (the routing tool's).
  "chat-route": "Chat route",
  // Not a model default: a provider order that puts a provider billing per use ahead of the plan's (the routing tool's).
  "provider-order": "Provider order",
  // Not a model default: a harness's accounts with one that can bill ahead of one that cannot (the harness_pools tool's).
  "harness-order": "Harness accounts",
};

export type PermissionRequestSummary = {
  id: string;
  status: "pending" | "approved" | "denied" | "expired";
  requesterId: string;
  targetId: string;
  question: string;
  asked: string;
  change: PermissionRequestChange;
  reason?: string;
  sessionKey?: string;
  createdAtMs: number;
  expiresAtMs: number;
};

/** The runtime's `details.reason` when a card no longer matches what it would change (registry.ts). */
export const PERMISSION_REQUEST_STALE = "terms_changed";

/** What changed when a card's approval is refused as stale (`runtime/src/permission-requests/registry.ts`). */
export const PERMISSION_REQUEST_STALE_WHATS = [
  "billing",
  "uses",
  "pool-missing",
  "pool-renamed",
  "pool-changed",
  "project-missing",
  "project-pool-invalid",
] as const;

export type PermissionRequestStaleWhat = (typeof PERMISSION_REQUEST_STALE_WHATS)[number];

/**
 * An Allow/Approve refused because what the card shows no longer holds: nothing changed, and the card says to ask again.
 * `what` is what changed: the account's billing, the pool's stored settings, or what it can be used for (anything else).
 */
export class PermissionRequestStaleError extends Error {
  readonly what: PermissionRequestStaleWhat;
  constructor(message: string, what: PermissionRequestStaleWhat) {
    super(message);
    this.name = "PermissionRequestStaleError";
    this.what = what;
  }
}

export async function resolvePermissionRequest(
  gateway: GatewayClient,
  id: string,
  decision: PermissionRequestDecision,
  /** The answer that goes with the approval of a card that asked for one: whether the account is on a plan. */
  answer?: { accountPlan: boolean },
): Promise<PermissionRequestSummary> {
  const response = await gateway.request("permission.request.resolve", { id, decision, ...answer });
  if (!response.ok) {
    const message = response.error?.message ?? "Could not answer the request.";
    const details = (response.error as { details?: { reason?: unknown; what?: unknown } } | undefined)?.details;
    const rawWhat = details?.what;
    const what: PermissionRequestStaleWhat =
      typeof rawWhat === "string" && (PERMISSION_REQUEST_STALE_WHATS as readonly string[]).includes(rawWhat)
        ? (rawWhat as PermissionRequestStaleWhat)
        : "uses";
    throw details?.reason === PERMISSION_REQUEST_STALE
      ? new PermissionRequestStaleError(message, what)
      : new Error(message);
  }
  return (response.payload as { request: PermissionRequestSummary }).request;
}

export async function listPermissionRequests(gateway: GatewayClient): Promise<PermissionRequestSummary[]> {
  const response = await gateway.request("permission.request.list", {});
  if (!response.ok) {
    throw new Error(response.error?.message ?? "Could not read the requests.");
  }
  return (response.payload as { requests?: PermissionRequestSummary[] }).requests ?? [];
}
