import type { HarnessEndpointModels } from "../../seat-keys/harness-session-registry.js";

/**
 * The models a harness that brings no model list of its own is told about behind Arc's endpoint (Kimi Code and
 * OpenCode): every model the endpoint serves from the session model's provider, by the qualified `provider/model` id
 * the OpenAI surface takes and nothing else (`llm-endpoint.md`, "The model list"), with the session's model first. Such a
 * harness names only the models its settings list, so it is never sent a model the endpoint does not serve.
 */
export type QualifiedEndpointModel = {
  /** `provider/model`, as the endpoint's `/models` lists it and its chat route takes it. */
  ref: string;
  /** The id without its provider: Arc's name for it (`harnessModelIdFor`). */
  id: string;
  contextWindow?: number;
  maxTokens?: number;
};

export function qualifiedEndpointModels(models: HarnessEndpointModels | undefined): {
  /** The session's model, qualified; undefined when the endpoint does not serve it. */
  main?: string;
  served: QualifiedEndpointModel[];
} {
  const provider = models?.provider;
  if (!models || !provider) {
    return { served: [] };
  }
  const served = models.served.map((model) => ({
    // A profile that spans providers names each model's own.
    ref: `${model.provider ?? provider}/${model.id}`,
    id: model.id,
    ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
    ...(model.maxTokens ? { maxTokens: model.maxTokens } : {}), // secret-scan-ok: a model's output limit
  }));
  const main = models.main ? `${provider}/${models.main}` : undefined;
  return {
    ...(main ? { main } : {}),
    served: [...served.filter((model) => model.ref === main), ...served.filter((model) => model.ref !== main)],
  };
}

/** The harness's own name for a served model behind the endpoint, and the reverse: one map for each direction. */
export type EndpointModelNaming = {
  /** Arc's name for a served model, the one its model control sends (`harnessModelIdFor`'s answer for the harness). */
  arc: (model: { id: string; names: Partial<Record<string, string>> }) => string | undefined;
  /** The harness's own name for it behind the endpoint, `provider` being the one the endpoint serves it from. */
  harness: (
    model: { id: string; names: Partial<Record<string, string>> },
    provider: string | undefined,
  ) => string | undefined;
};

/**
 * A harness that knows a served model by a name built from its qualified id (`prefix` + `provider/model`: OpenCode puts
 * its provider's name first), and that Arc names by the id's last part, as it names any model of a harness
 * whose names the catalogue does not keep (`harnessModelIdFor`: `openrouter`'s `anthropic/x` is `x`).
 */
export function qualifiedModelNaming(prefix = ""): EndpointModelNaming {
  return {
    arc: (model) => model.id.slice(model.id.lastIndexOf("/") + 1),
    harness: (model, provider) => (provider ? `${prefix}${provider}/${model.id}` : undefined),
  };
}
