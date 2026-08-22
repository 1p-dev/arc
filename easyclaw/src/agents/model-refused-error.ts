import type { RunPrimaryRefusal } from "./model-selection.js";

/**
 * A run refused before dispatch because the model the caller named cannot be
 * used here.
 *
 * The refusal itself is old and correct; what was missing is that it left the
 * selection layer as a bare `Error`, so every consumer downstream had to guess
 * what it meant. On the OpenAI-compatible surfaces that guess came out as
 * `500 api_error` -- "our fault, try again" -- for what is squarely a client
 * error, and a well-behaved client retries 5xx with backoff, so a typo in a
 * model id earned a retry storm instead of an immediate, readable rejection
 * (#533).
 *
 * Carrying the refusal reason rather than a formatted sentence is the point:
 * the reason vocabulary already exists and is owned by `model-selection.ts`,
 * and matching on prose is how a classifier silently rots when someone
 * improves the wording.
 */
export class ModelRefusedError extends Error {
  readonly refusal: RunPrimaryRefusal;
  /** The model as the caller wrote it, for the message and for logs. */
  readonly requestedModel: string;
  /** The agent the request was addressed to, when one is known. */
  readonly agentId?: string;

  constructor(params: {
    message: string;
    refusal: RunPrimaryRefusal;
    requestedModel: string;
    agentId?: string;
  }) {
    super(params.message);
    this.name = "ModelRefusedError";
    this.refusal = params.refusal;
    this.requestedModel = params.requestedModel;
    this.agentId = params.agentId;
  }
}

export function isModelRefusedError(err: unknown): err is ModelRefusedError {
  return err instanceof ModelRefusedError;
}

/**
 * How a refusal reads on an HTTP surface.
 *
 * Two cases stay distinguishable on purpose, because the caller's next move
 * differs: a model we have never heard of is a typo or a wrong endpoint, while
 * a model that exists but is closed to this caller is a configuration
 * question. Collapsing them would tell an integrator to check their spelling
 * when the spelling was fine.
 *
 * THIS ENDPOINT HAS NO MODEL LISTING, and the message says so rather than
 * pointing somewhere (#567). Do not "improve" it by adding `GET /v1/models`
 * back: that is the obvious sentence, both of the people who worked on this
 * reached for it, and it is wrong. This gateway does not serve that route on any
 * host. The sole models route is the protocol proxy's, registered once in
 * `gateway/protocol-proxy-endpoints.ts` and matched in `protocol-proxy-http.ts`;
 * the direct OpenAI-compatible surface is POST-only and single-path
 * -- `/v1/chat/completions` and `/v1/responses` -- with no sibling listing.
 *
 * So a DIRECT caller has no listing to be sent to, and any sentence implying one
 * is false however it is phrased. What such a caller can actually do is address
 * an agent, or ask the operator, and that is what they are told; the proxy
 * listing is named as what it is, a different surface, rather than as their
 * remedy.
 *
 * The failure that exposed it is the expensive kind. A missing route falls
 * through to the web app, which answers **200 with HTML**, so a client that
 * checks the status and then parses JSON fails on a success response rather than
 * on a 404 it could handle.
 *
 * Two plausible-sounding fixes do not work, recorded because both were proposed.
 * Deriving the path from the request yields `/v1/models` again, since a caller
 * who reached `POST /v1/responses` already has base `/v1`. Naming both paths and
 * letting the caller choose is worse than it sounds, because one of the two is
 * not a route at all. Whether the direct surface SHOULD serve `GET /v1/models`
 * beside its POSTs, which is the OpenAI shape a caller expects, is a separate
 * question and a bigger one than the wording.
 */
export type ModelRefusalHttpShape = {
  status: number;
  code: "model_not_found" | "model_not_available";
  /** What went wrong and what to do about it, addressed to the caller. */
  message: string;
};

export function describeModelRefusalForHttp(err: ModelRefusedError): ModelRefusalHttpShape {
  const model = err.requestedModel;
  if (err.refusal === "not_in_catalog") {
    return {
      status: 404,
      code: "model_not_found",
      message:
        `The model \`${model}\` is not available on this instance. ` +
        "Address an agent directly with `agent:<id>` and let routing choose the model, " +
        "or ask the operator which models this instance serves. This endpoint has no " +
        "model listing; the proxy surface exposes one at `GET /proxy/openai/v1/models`.",
    };
  }
  // not_allowed / provider_switched_off / model_ignored: the model is real, but
  // this caller cannot have it. 403 rather than 404 so a correct id is not
  // reported as a typo, and never 5xx: retrying changes nothing.
  const forAgent = err.agentId ? ` for agent \`${err.agentId}\`` : "";
  return {
    status: 403,
    code: "model_not_available",
    message:
      `${err.message} The model exists but is not available${forAgent} right now, so retrying ` +
      "will not help. Address an agent with `agent:<id>` and let routing choose, or ask " +
      "the operator to open this model. This endpoint has no model listing; the proxy " +
      "surface exposes one at `GET /proxy/openai/v1/models`.",
  };
}
