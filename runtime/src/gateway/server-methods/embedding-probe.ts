import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { loadConfig } from "../../config/config.js";
import { redactSensitiveText } from "../../logging/redact.js";
import { memoryEmbeddingAdapter } from "../../memory/embedding-catalogue.js";
import { probeEmbeddingModel } from "../../memory/embedding-probe.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

const MAX_MODEL_ID_CHARS = 200;
// A model id is a short word with dots, dashes, colons and slashes. Gemini's client puts it in the request path,
// so a `?`, a `#`, a space or a `..` segment must never reach it (a caller could steer the path on the provider's host).
const MODEL_ID = /^[A-Za-z0-9._:/-]+$/;

function requiredString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * `embedding.probe`: the Test button on Admin > Embedding Models. One tiny,
 * billed-to-the-cent embedding call to the named model on its provider's
 * connection, through memory search's own path (memory/embedding-probe.ts). A
 * model that cannot embed is an answer, not an error: it comes back as
 * `result` with `ok: false` and the reason, like `providers.probe` and
 * `judge.probe`. Write scope, because it spends a request. `provider` is memory's
 * name for it (`gemini`) or the catalogue's (`google`), as the page lists them.
 */
export const embeddingProbeHandlers: GatewayRequestHandlers = {
  "embedding.probe": async ({ params, respond }) => {
    const provider = requiredString(params.provider);
    const model = requiredString(params.model);
    if (!provider || !model) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "embedding.probe needs provider and model"));
      return;
    }
    if (model.length > MAX_MODEL_ID_CHARS || !MODEL_ID.test(model) || model.split("/").includes("..")) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "embedding.probe model is not a model id"));
      return;
    }
    if (!memoryEmbeddingAdapter(provider)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "embedding.probe provider is not an embedding provider"),
      );
      return;
    }
    try {
      const result = await probeEmbeddingModel({
        provider,
        model,
        cfg: loadConfig(),
        // The directory the Embedding Models page's own answer reads (models.purposes), so the two agree.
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
