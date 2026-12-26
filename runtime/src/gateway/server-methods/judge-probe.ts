import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { loadConfig } from "../../config/config.js";
import { probeJudgementModel } from "../../judge/probe.js";
import { judgementAdapterProviders } from "../../judge/service.js";
import { redactSensitiveText } from "../../logging/redact.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { isOwnerOperatorCaller } from "./agent-config-writer.js";
import type { GatewayRequestHandlers } from "./types.js";

const MAX_MODEL_ID_CHARS = 200;

function requiredString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * `judge.probe`: the Test button on Admin > Decision Models. One real,
 * billed-to-the-cent call to the named decision model through the judge's own
 * path (judge/probe.ts). A failure of the model is an answer, not an error: it
 * comes back as `result` with `ok: false` and the failure's kind, like
 * `providers.probe`. Write scope, because it spends a request.
 */
export const judgeProbeHandlers: GatewayRequestHandlers = {
  "judge.probe": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "Only an owner connection may probe decision models."),
      );
      return;
    }
    const provider = requiredString(params.provider);
    const model = requiredString(params.model);
    if (!provider || !model) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "judge.probe needs provider and model"));
      return;
    }
    if (model.length > MAX_MODEL_ID_CHARS || /\s/.test(model)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "judge.probe model is not a model id"));
      return;
    }
    if (!judgementAdapterProviders().includes(provider)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "judge.probe provider is not a decision model provider"),
      );
      return;
    }
    try {
      const result = await probeJudgementModel({
        provider,
        model,
        cfg: loadConfig(),
        agentDir: resolvePlayerOneCodingAgentDir(),
      });
      respond(true, { result }, undefined);
    } catch (error) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.UNAVAILABLE,
          redactSensitiveText(error instanceof Error ? error.message : String(error), { mode: "tools" }),
        ),
      );
    }
  },
};
