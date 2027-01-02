/**
 * Gateway RPC handlers for the signed `updates.1p.dev/latest.json` feed and
 * the owner's update choices:
 *
 * - `updates.status` (READ): returns the current status snapshot (`installKind`,
 *   versions, real model-list date, policy, choice prompt state, verified pending
 *   updates). Callable by the operator UI and by agents via the read-only
 *   `updates_status` tool. Never triggers outbound network requests.
 * - `updates.checkNow` (ADMIN, direct owner operator only): runs one immediate
 *   signed `latest.json` check on demand. Refused with `choice_required` while
 *   `needsChoice` is true.
 * - `updates.dismissChoicePrompt` (ADMIN, direct owner operator only): handles
 *   clicking `×` on the first Home notice; updates only `<state>/updates/state.json`
 *   (7-day snooze returning once) without writing `1p.json`.
 * - `updates.setPolicy` (ADMIN, direct owner operator only): atomically merges
 *   and saves `update.arc`, `update.models`, and `update.choiceSetAt` inside
 *   `mutateConfigFile`, clears any choice-prompt snooze, audits the actor, and
 *   live-reloads the poller without restarting the gateway.
 * - `updates.previewModels` (ADMIN, direct owner operator only): fetches and
 *   verifies the pending model list in memory (writes nothing to disk) and
 *   returns the structured diff (real dates, added/updated/retired models with
 *   same-account & tokenizer-adjusted cost metadata, unseen news). Refused while
 *   `needsChoice` is true or model refreshes are off.
 * - `updates.applyModels` (ADMIN, direct owner operator only): verifies and swaps
 *   the pending model list live without restarting. Refused while `needsChoice`
 *   is true or `PLAYER_ONE_MODEL_CATALOGUE_REFRESH=off`.
 */

import { mutateConfigFile, SKIP_WRITE } from "../../config/mutate.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { PreviewPendingModelsOutcome } from "../../updates/models-preview.js";
import {
  type ApplyModelsOutcome,
  createUpdatesCoordinator,
  getGatewayUpdatesCoordinator,
  type UpdatesCoordinator,
  type UpdatesStatusSnapshot,
} from "../../updates/update-coordinator.js";
import type { UpdateChoiceMode } from "../../updates/update-policy.js";
import { connectionUser } from "../connection-user.js";
import { formatControlPlaneActor, resolveControlPlaneActor } from "../control-plane-audit.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { isDirectOwnerOperatorCaller } from "./agent-config-writer.js";
import type { GatewayClient, GatewayRequestHandlers, RespondFn } from "./types.js";

export const UPDATES_STATUS_METHOD = "updates.status" as const;
export const UPDATES_CHECK_NOW_METHOD = "updates.checkNow" as const;
export const UPDATES_DISMISS_CHOICE_PROMPT_METHOD = "updates.dismissChoicePrompt" as const;
export const UPDATES_SET_POLICY_METHOD = "updates.setPolicy" as const;
export const UPDATES_PREVIEW_MODELS_METHOD = "updates.previewModels" as const;
export const UPDATES_APPLY_MODELS_METHOD = "updates.applyModels" as const;

const OWNER_ONLY_UPDATES_REFUSAL =
  "Only the owner from Arc's own UI or CLI can change update settings, dismiss the choice notice, check for updates, preview pending models, or apply model list updates.";
const VALID_CHOICE_MODES = new Set<string>(["auto", "notify", "off"]);
const SET_POLICY_ALLOWED_KEYS = new Set<string>(["arc", "models", "keepBothOff"]);

const log = createSubsystemLogger("gateway/updates");

export type UpdatesHandlerDeps = {
  coordinator?: () => UpdatesCoordinator;
  now?: () => number;
  log?: { info: (message: string) => void; warn: (message: string) => void };
};

function defaultCoordinator(): UpdatesCoordinator {
  return getGatewayUpdatesCoordinator() ?? createUpdatesCoordinator();
}

function formatAuditActor(client: GatewayClient | null): string {
  const user = connectionUser(client);
  const actor = formatControlPlaneActor(resolveControlPlaneActor(client));
  return `user=${user?.id ?? "none"} ${actor}`;
}

function requireDirectOwner(client: GatewayClient | null, method: string, respond: RespondFn): boolean {
  if (isDirectOwnerOperatorCaller(client)) {
    return true;
  }
  respond(
    false,
    undefined,
    errorShape(ErrorCodes.INVALID_REQUEST, `${method} refused: ${OWNER_ONLY_UPDATES_REFUSAL}`, {
      details: { code: "owner_only" },
    }),
  );
  return false;
}

type ParsedSetPolicyInput =
  | {
      ok: true;
      arc?: UpdateChoiceMode;
      models?: UpdateChoiceMode;
      keepBothOff: boolean;
    }
  | { ok: false; message: string };

function normalizeExistingMode(value: unknown): UpdateChoiceMode | undefined {
  return typeof value === "string" && VALID_CHOICE_MODES.has(value) ? (value as UpdateChoiceMode) : undefined;
}

function parseSetPolicyParams(raw: unknown): ParsedSetPolicyInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, message: "updates.setPolicy requires an object payload." };
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!SET_POLICY_ALLOWED_KEYS.has(key)) {
      return { ok: false, message: `updates.setPolicy received unknown field "${key}".` };
    }
  }
  if (obj.keepBothOff !== undefined && typeof obj.keepBothOff !== "boolean") {
    return { ok: false, message: "keepBothOff must be a boolean." };
  }
  const keepBothOff = obj.keepBothOff === true;
  if (keepBothOff) {
    if (obj.arc !== undefined && obj.arc !== "off") {
      return { ok: false, message: 'keepBothOff cannot be combined with arc !== "off".' };
    }
    if (obj.models !== undefined && obj.models !== "off") {
      return { ok: false, message: 'keepBothOff cannot be combined with models !== "off".' };
    }
    return { ok: true, arc: "off", models: "off", keepBothOff: true };
  }
  let arc: UpdateChoiceMode | undefined;
  if (obj.arc !== undefined) {
    if (typeof obj.arc !== "string" || !VALID_CHOICE_MODES.has(obj.arc)) {
      return { ok: false, message: 'arc must be one of "auto", "notify", or "off".' };
    }
    arc = obj.arc as UpdateChoiceMode;
  }
  let models: UpdateChoiceMode | undefined;
  if (obj.models !== undefined) {
    if (typeof obj.models !== "string" || !VALID_CHOICE_MODES.has(obj.models)) {
      return { ok: false, message: 'models must be one of "auto", "notify", or "off".' };
    }
    models = obj.models as UpdateChoiceMode;
  }
  if (arc === undefined && models === undefined) {
    return { ok: false, message: "updates.setPolicy requires arc, models, or keepBothOff: true." };
  }
  return { ok: true, arc, models, keepBothOff: false };
}

export function createUpdatesHandlers(deps: UpdatesHandlerDeps = {}): GatewayRequestHandlers {
  const resolveCoordinator = deps.coordinator ?? defaultCoordinator;
  const now = deps.now ?? Date.now;
  const logger = deps.log ?? log;

  return {
    [UPDATES_STATUS_METHOD]: ({ respond }) => {
      const status: UpdatesStatusSnapshot = resolveCoordinator().getStatus();
      respond(true, status);
    },

    [UPDATES_CHECK_NOW_METHOD]: async ({ client, respond }) => {
      if (!requireDirectOwner(client, UPDATES_CHECK_NOW_METHOD, respond)) {
        return;
      }
      const coordinator = resolveCoordinator();
      const current = coordinator.getStatus();
      if (current.needsChoice) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "Choose your update settings before checking for updates.", {
            details: { code: "choice_required" },
          }),
        );
        return;
      }
      logger.info(`updates.checkNow requested ${formatAuditActor(client)}`);
      const status = await coordinator.checkNow({ manual: true });
      respond(true, { status });
    },

    [UPDATES_DISMISS_CHOICE_PROMPT_METHOD]: ({ client, respond }) => {
      if (!requireDirectOwner(client, UPDATES_DISMISS_CHOICE_PROMPT_METHOD, respond)) {
        return;
      }
      const coordinator = resolveCoordinator();
      const current = coordinator.getStatus();
      if (current.isHosted || !current.needsChoice) {
        respond(true, { status: current });
        return;
      }
      logger.info(`updates.dismissChoicePrompt ${formatAuditActor(client)}`);
      const status = coordinator.dismissChoicePrompt();
      respond(true, { status });
    },

    [UPDATES_SET_POLICY_METHOD]: async ({ client, params, respond }) => {
      if (!requireDirectOwner(client, UPDATES_SET_POLICY_METHOD, respond)) {
        return;
      }
      const coordinator = resolveCoordinator();
      const before = coordinator.getStatus();
      if (before.isHosted) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "Hosted installation updates are managed by your hosting platform and cannot be changed here.",
            { details: { code: "hosted_managed" } },
          ),
        );
        return;
      }
      const parsed = parseSetPolicyParams(params);
      if (!parsed.ok) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, parsed.message));
        return;
      }

      let incompleteInitialChoice = false;
      let written: { arc: UpdateChoiceMode; models: UpdateChoiceMode } | typeof SKIP_WRITE;
      try {
        written = await mutateConfigFile(
          (freshConfig) => {
            const existing = (freshConfig.update ?? {}) as Record<string, unknown>;
            const existingArc = normalizeExistingMode(existing.arc);
            const existingModels = normalizeExistingMode(existing.models);
            const existingChoiceSetAt =
              typeof existing.choiceSetAt === "string" && existing.choiceSetAt.trim().length > 0
                ? existing.choiceSetAt.trim()
                : undefined;
            const hasExistingChoice = Boolean(existingChoiceSetAt || existingArc || existingModels);

            if (!hasExistingChoice && (parsed.arc === undefined || parsed.models === undefined)) {
              incompleteInitialChoice = true;
              return SKIP_WRITE;
            }

            const nextArc: UpdateChoiceMode = parsed.arc ?? existingArc ?? "off";
            const nextModels: UpdateChoiceMode = parsed.models ?? existingModels ?? "auto";
            const choiceSetAt = existingChoiceSetAt ?? new Date(now()).toISOString();

            freshConfig.update = {
              ...existing,
              arc: nextArc,
              models: nextModels,
              choiceSetAt,
            };
            return { arc: nextArc, models: nextModels };
          },
          { label: "updates.setPolicy" },
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.warn(`updates.setPolicy config write failed ${formatAuditActor(client)}: ${message}`);
        respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, `Could not save update settings: ${message}`));
        return;
      }

      if (incompleteInitialChoice || written === SKIP_WRITE) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "Choose settings for both Arc versions and the model list (or pass keepBothOff: true).",
          ),
        );
        return;
      }

      logger.info(`updates.setPolicy arc=${written.arc} models=${written.models} ${formatAuditActor(client)}`);
      const status = coordinator.reloadPolicy({ triggerCheckIfEnabled: true, clearSnooze: true });
      respond(true, { status });
    },

    [UPDATES_PREVIEW_MODELS_METHOD]: async ({ client, respond }) => {
      if (!requireDirectOwner(client, UPDATES_PREVIEW_MODELS_METHOD, respond)) {
        return;
      }
      const outcome: PreviewPendingModelsOutcome = await resolveCoordinator().previewModels();
      if (!outcome.ok) {
        respond(
          false,
          undefined,
          errorShape(outcome.kind === "network" ? ErrorCodes.UNAVAILABLE : ErrorCodes.INVALID_REQUEST, outcome.reason, {
            details: {
              kind: outcome.kind,
              ...(outcome.code ? { code: outcome.code } : {}),
            },
          }),
        );
        return;
      }
      respond(true, outcome.preview);
    },

    [UPDATES_APPLY_MODELS_METHOD]: async ({ client, respond }) => {
      if (!requireDirectOwner(client, UPDATES_APPLY_MODELS_METHOD, respond)) {
        return;
      }
      logger.info(`updates.applyModels requested ${formatAuditActor(client)}`);
      const outcome: ApplyModelsOutcome = await resolveCoordinator().applyModels();
      if (!outcome.ok) {
        logger.warn(`updates.applyModels refused (${outcome.code}) ${formatAuditActor(client)}: ${outcome.reason}`);
        respond(
          false,
          undefined,
          errorShape(outcome.code === "network" ? ErrorCodes.UNAVAILABLE : ErrorCodes.INVALID_REQUEST, outcome.reason, {
            details: { code: outcome.code },
          }),
        );
        return;
      }
      logger.info(
        `updates.applyModels applied=${outcome.applied} rev=${outcome.previousRevision}->${outcome.revision} ${formatAuditActor(client)}`,
      );
      respond(true, {
        applied: outcome.applied,
        revision: outcome.revision,
        previousRevision: outcome.previousRevision,
        changedProviders: outcome.changedProviders,
        status: outcome.status,
      });
    },
  };
}

export const updatesHandlers: GatewayRequestHandlers = createUpdatesHandlers();
