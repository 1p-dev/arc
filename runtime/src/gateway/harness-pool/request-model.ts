/**
 * The endpoint's safety net for a harness's key on the OpenAI surface (chat completions and Responses alike): a model
 * the endpoint does not serve, named by a harness session's key, is served as the model its session was started on
 * (`harnessSessionModelOfKey`), logged `evt=harness-model-mapped`, rather than answered 404. A harness behind the
 * endpoint is handed only served ids (the acpx plugin's `harness-endpoint.ts`), so this catches what it names all the
 * same: a release's own default, a background model its settings did not reach. Only on the provider the request
 * named, since the pool, its sticky account and its limits were opened for that one. A served id is served as named,
 * and any other key's 404 stands.
 */

import type { PlayerOneConfig } from "../../config/config.js";
import { harnessSessionModelOfKey } from "../../seat-keys/harness-session-registry.js";
import { parseProtocolProxyModel } from "../protocol-proxy-endpoints.js";
import { ProtocolRequestError } from "../protocol-proxy-errors.js";
import type { ProtocolProxyModel } from "../protocol-proxy-inference.js";
import type { HarnessCaller } from "./caller.js";
import { logHarnessModelMapped, qualifyHarnessModel } from "./model-id.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `resolve` the request's model, falling back to the session's own for a harness's key the endpoint 404s. */
export async function resolveHarnessRequestModel(params: {
  request: unknown;
  caller: HarnessCaller | undefined;
  keyId: string | undefined;
  cfg: PlayerOneConfig | undefined;
  resolve: (request: unknown) => Promise<ProtocolProxyModel>;
}): Promise<ProtocolProxyModel> {
  const { request, caller, keyId, cfg } = params;
  try {
    return await params.resolve(request);
  } catch (error) {
    const main = caller?.harness && keyId ? harnessSessionModelOfKey(keyId) : undefined;
    const own = main
      ? main.provider
        ? `${main.provider}/${main.id}`
        : qualifyHarnessModel(main.id, caller, cfg)
      : undefined;
    const asked = isRecord(request) ? String(request.model) : "";
    const requested = parseProtocolProxyModel(asked);
    const sameProvider = own !== undefined && parseProtocolProxyModel(own)?.provider === requested?.provider;
    if (
      !(error instanceof ProtocolRequestError) ||
      error.status !== 404 ||
      !keyId ||
      !own ||
      !sameProvider ||
      own === asked ||
      !isRecord(request)
    ) {
      throw error;
    }
    request.model = own;
    const served = await params.resolve(request);
    logHarnessModelMapped({ keyId, asked, served: own });
    return served;
  }
}
