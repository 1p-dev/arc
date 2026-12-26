import { harnessDefinitionOf } from "../../canon/harnesses/index.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resetDamagedHarnessSettings } from "../harness-pool/settings-reset.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { isOwnerOperatorCaller } from "./agent-config-writer.js";
import type { GatewayRequestHandler } from "./types.js";

const log = createSubsystemLogger("gateway/harness-pool");

/** The refusals that are the store's trouble, not the request's. */
const UNAVAILABLE_CODES: ReadonlySet<string> = new Set(["settings_unavailable", "copy_failed"]);

/**
 * `harnesses.settings.reset { harness, resetKeeps, poolId? }`: replace a harness's damaged settings
 * (`harness-pool/settings-reset.ts`). `resetKeeps` is what the operator was shown the reset keeps
 * (`harnesses.pool.get`'s `storedSettings`). It decides which accounts pay, so only the operator's own connection may,
 * as for a change to a pool. Every refusal carries its code in `error.details.code`.
 */
export const resetHarnessSettingsHandler: GatewayRequestHandler = async ({ params, respond, client }) => {
  const refuse = (code: string, message: string) =>
    respond(
      false,
      undefined,
      errorShape(UNAVAILABLE_CODES.has(code) ? ErrorCodes.UNAVAILABLE : ErrorCodes.INVALID_REQUEST, message, {
        details: { code },
      }),
    );
  if (!isOwnerOperatorCaller(client)) {
    refuse("owner_only", "Only the operator can reset a harness's settings: it decides which accounts pay.");
    return;
  }
  const definition = typeof params.harness === "string" ? harnessDefinitionOf(params.harness) : undefined;
  if (!definition) {
    refuse("invalid_harness", "harnesses.settings.reset needs a harness Arc runs, such as claude or codex");
    return;
  }
  const { resetKeeps } = params;
  if (resetKeeps !== "rest" && resetKeeps !== "nothing") {
    refuse(
      "reset_keeps_required",
      "harnesses.settings.reset needs resetKeeps (rest or nothing), as harnesses.pool.get gave it",
    );
    return;
  }
  const outcome = await resetDamagedHarnessSettings({ definition, poolId: params.poolId, resetKeeps });
  if (!outcome.ok) {
    refuse(outcome.code, outcome.message);
    return;
  }
  const { poolId, kept } = outcome;
  log.info(`evt=harness-settings-reset harness=${definition.id} pool=${poolId ?? "-"} kept=${kept} by=operator`);
  respond(
    true,
    {
      ok: true,
      harness: definition.id,
      transportMode: definition.transportMode,
      ...(poolId ? { poolId } : {}),
      kept,
    },
    undefined,
  );
};
