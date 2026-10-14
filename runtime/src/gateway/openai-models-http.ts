import type { IncomingMessage, ServerResponse } from "node:http";
import { listServableModels } from "../agents/servable-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { AuthRateLimiter } from "./auth-rate-limit.js";
import type { ResolvedGatewayAuth } from "./auth.js";
import { authorizeGatewayBearerRequestOrReply } from "./http-auth-helpers.js";
import { sendJson } from "./http-common.js";
import { listAgentsForGateway } from "./session-utils.js";

/**
 * `GET /v1/models` on the direct OpenAI-compatible surface (#571).
 *
 * It did not exist before, which is not the same as having been declined: the
 * surface served `POST /v1/chat/completions` and `POST /v1/responses` with no
 * listing beside them, so a client doing the ordinary thing -- list, then choose
 * -- had nowhere to look, and a request for the missing route fell through to
 * the web app and came back 200 with HTML (#567). So the route exists.
 *
 * IT IS BEHIND THE SAME AUTH AS THE POSTS, and by construction rather than by
 * imitation: this calls `authorizeGatewayBearerRequestOrReply`, the same
 * function `handleGatewayPostJsonEndpoint` calls for those routes, with the same
 * `auth`, rate limiter and proxy settings threaded from the same options. An
 * unauthenticated GET is refused by the same code that refuses an
 * unauthenticated POST, so the two cannot drift apart.
 *
 * WHAT IT LISTS is what the surface will accept, computed by the admission
 * predicate itself -- see `agents/servable-models.ts`. That is deliberately NOT
 * `1p models list`'s configured set, which is a smaller and different
 * thing.
 *
 * Agent selectors are listed alongside the models because they are valid values
 * for the same field: `easy:<id>` addresses an agent and lets routing choose
 * the model, and a client reading this list to decide what it may send needs to
 * see them. They are marked `owned_by: "easy"` so a caller can tell the two
 * kinds apart without parsing the id.
 *
 * The advertised spelling is the Easy one (product gap 89). `openclaw:<id>` is
 * still ACCEPTED by every POST surface and always will be -- it is pasted into
 * third-party client configuration that nobody will migrate -- but a listing is
 * what a new integration copies, so a listing should not teach the old name.
 * `resolveAgentIdFromModel` in http-utils.ts owns which spellings are accepted.
 */

export type OpenAiModelsHttpOptions = {
  auth: ResolvedGatewayAuth;
  cfg: PlayerOneConfig;
  trustedProxies?: string[];
  allowRealIpFallback?: boolean;
  rateLimiter?: AuthRateLimiter;
  allowAuthModeNone?: boolean;
};

export const OPENAI_MODELS_PATHNAME = "/v1/models";

/** The agent-selector spelling this listing advertises. */
export const AGENT_SELECTOR_PREFIX = "easy:";
/** The `owned_by` marker that tells an agent selector from a served model. */
export const AGENT_SELECTOR_OWNER = "easy";

export async function handleOpenAiModelsHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: OpenAiModelsHttpOptions,
): Promise<boolean> {
  const url = new URL(req.url ?? "/", `http://${req.headers.host || "localhost"}`);
  if (url.pathname !== OPENAI_MODELS_PATHNAME) {
    return false;
  }

  // Answer 405 rather than falling through on a wrong method. Falling through is
  // how this route came to answer 200 with HTML in the first place.
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.setHeader("Allow", "GET");
    sendJson(res, 405, {
      error: { message: "Method Not Allowed", type: "invalid_request_error" },
    });
    return true;
  }

  const authorized = await authorizeGatewayBearerRequestOrReply({
    req,
    res,
    auth: opts.auth,
    trustedProxies: opts.trustedProxies,
    allowRealIpFallback: opts.allowRealIpFallback,
    rateLimiter: opts.rateLimiter,
    allowAuthModeNone: opts.allowAuthModeNone,
  });
  if (!authorized) {
    return true;
  }

  let data: Array<{ id: string; object: "model"; created: number; owned_by: string }> = [];
  try {
    const servable = await listServableModels({ cfg: opts.cfg });
    const agents = listAgentsForGateway(opts.cfg).agents;
    data = [
      ...servable.map((entry) => ({
        id: entry.id,
        object: "model" as const,
        created: 0,
        owned_by: entry.provider,
      })),
      ...agents.map((agent) => ({
        id: `${AGENT_SELECTOR_PREFIX}${agent.id}`,
        object: "model" as const,
        created: 0,
        owned_by: AGENT_SELECTOR_OWNER,
      })),
    ];
  } catch {
    // A catalogue that cannot be loaded is a 503, not an empty list: an empty
    // `data` reads as "this instance serves nothing", which is a different and
    // wrong answer.
    sendJson(res, 503, {
      error: { message: "Model catalogue is temporarily unavailable.", type: "api_error" },
    });
    return true;
  }

  sendJson(res, 200, { object: "list", data });
  return true;
}
