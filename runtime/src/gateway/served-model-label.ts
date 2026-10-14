import { resolveAgentIdFromModel } from "./http-utils.js";

/**
 * Which model an OpenAI-compatible response should report.
 *
 * One owner for a fact that already has four correct consumers elsewhere in
 * the repo (`auto-reply/reply/agent-runner.ts`,
 * `auto-reply/reply/followup-runner.ts`, `agents/command/session-store.ts`,
 * `cron/isolated-agent/run.ts`), all of which answer "which model served
 * this" with `result.meta?.agentMeta?.model`. The HTTP surfaces answered it
 * with the caller's request string instead, so a caller could name one
 * `provider/model`, be served by another after a fallback, and receive HTTP
 * 200 labeled with the model it asked for (#489).
 *
 * Three things make this less trivial than swapping one field.
 *
 * **Vocabulary.** `agentMeta` carries `provider` and `model` separately and
 * `model` is the BARE id (`echo-16k`), while a caller that names a model on
 * these surfaces writes it provider-qualified (`player-one-dev-fake/echo-16k`).
 * Returning the bare id would change what the field means AND break
 * round-trip: a bare id has no `/`, so the next request is no longer
 * classified as a provider-qualified override and takes a different branch
 * entirely. The label is therefore composed back into the caller's
 * vocabulary.
 *
 * **Not every caller named a model.** `model: "agent:<id>"` (and its
 * `easy:<id>` / `easy/<id>` / `openclaw:<id>` / `openclaw/<id>` spellings) is
 * an alias, and `proxy` is a
 * mode. Those are a different namespace, not an unqualified model id, so they
 * are echoed unchanged. Everything else is treated as the caller naming a
 * model -- including a BARE id, one with no provider -- and answers with the
 * canonical `provider/model` form of whatever served.
 *
 * Bare ids were deliberately excluded when this first landed, and the operator
 * widened it: "we should report the full provider/model format that most
 * systems use". **This is the change with the widest blast radius here**,
 * because a bare id is how most off-the-shelf clients address us: a client that
 * sends a bare id now gets back the `provider/model` of whatever served. That is the
 * intent -- a bare id names a model that routing ignores entirely, so echoing
 * it claimed a model that never ran -- but an integrator meeting it for the
 * first time should find this paragraph rather than a diff.
 *
 * One rule serves both surfaces even though they disagree about what `model`
 * means: on `/v1/chat/completions` a qualified id is a real model override,
 * while on `/v1/responses` it selects no agent and sets no model, so the
 * caller's model string is silently ignored by routing and echoed back at them
 * -- the same defect, one degree worse.
 *
 * **A streamed turn has no single answer.** A turn can be continued on a
 * SECOND model after it has already produced output
 * (`stripTrailingFailedAssistantMessages` + `continueFailedTurn` in
 * `agents/pi-embedded-runner/run/`), so one response-level label cannot be
 * true of the whole stream. `resolveServedModelLabel` therefore answers only
 * for a COMPLETED run; streaming uses `resolveActiveModelLabel`, which labels
 * each chunk with the model producing that chunk.
 */

/** The served identity, as the run reported it. Both fields are bare ids. */
export type ServedModelIdentity = {
  provider?: string;
  model?: string;
};

/**
 * Read the served provider/model off a completed run result. Written as a
 * defensive read because the result crosses a plugin boundary and arrives as
 * `unknown` at both call sites.
 */
export function readServedModelIdentity(result: unknown): ServedModelIdentity {
  const meta = (result as { meta?: unknown } | null | undefined)?.meta;
  if (!meta || typeof meta !== "object") {
    return {};
  }
  const agentMeta = (meta as { agentMeta?: unknown }).agentMeta;
  if (!agentMeta || typeof agentMeta !== "object") {
    return {};
  }
  const record = agentMeta as { provider?: unknown; model?: unknown };
  const provider = typeof record.provider === "string" ? record.provider.trim() : "";
  const model = typeof record.model === "string" ? record.model.trim() : "";
  return {
    provider: provider.length > 0 ? provider : undefined,
    model: model.length > 0 ? model : undefined,
  };
}

/** The served identity as one string, in the caller's vocabulary. */
export function formatServedModelLabel(served: ServedModelIdentity): string | undefined {
  if (!served.model) {
    return undefined;
  }
  return served.provider ? `${served.provider}/${served.model}` : served.model;
}

/**
 * The `model` value to report for a completed, non-streamed run.
 *
 * Returns the requested string unchanged for an agent alias or proxy mode, or
 * when the run reported no model; otherwise the canonical `provider/model` of
 * whatever served.
 */
export function resolveServedModelLabel(params: {
  /** Exactly what goes on the response today: the caller's string. */
  requested: string;
  /** Proxy mode never claims a model id; its label is the mode. */
  proxyMode?: boolean;
  /** The completed run result. */
  result: unknown;
}): string {
  if (params.proxyMode || !requestNamesAModel(params.requested)) {
    return params.requested;
  }
  return formatServedModelLabel(readServedModelIdentity(params.result)) ?? params.requested;
}

/**
 * Did the caller name a MODEL, rather than address an agent?
 *
 * True for anything that is not an agent alias: `provider/model`, a bare
 * id with no provider, or a string routing cannot place at all. False only for
 * `agent:<id>` and its `easy:<id>` / `easy/<id>` / `openclaw:<id>` /
 * `player-one/<id>` spellings, which
 * select an agent and never claimed to be a model. Proxy mode is handled by
 * its own flag at the call sites, since `proxy` is a mode rather than a name.
 */
export function requestNamesAModel(requested: string | undefined): boolean {
  const raw = requested?.trim() ?? "";
  return raw.length > 0 && !resolveAgentIdFromModel(raw);
}

/**
 * The dispatch currently producing output, as the runner records it on the run
 * context. Structurally typed rather than imported so this module stays free of
 * the events layer, and so it reads as absent (falling back to the requested
 * id, today's behaviour) on any run whose context predates the writer.
 */
export type ActiveModelIdentity = {
  activeProvider?: string;
  activeModel?: string;
};

/**
 * The `model` value for ONE streamed chunk: the model producing that chunk.
 *
 * Streaming cannot carry a single honest label, because a turn interrupted
 * after partial output continues on a different model and both models' output
 * lands on one stream. Every SSE chunk carries its own `model` field, so the
 * truth is expressible per chunk: early chunks name the model that began the
 * answer, later chunks name the one that finished it, and a mid-stream switch
 * becomes visible rather than hidden.
 *
 * The residual is deliberate and was priced by the operator: a client that
 * reads `model` from the first chunk only, and treats it as the whole
 * response, sees the earlier model when a switch happened. The wire format has
 * no way to say "the model changed" -- the API being emulated never does it --
 * and the ruling was "just return the last model that served the request - if
 * there's a gap, that's fine - it cant be helped easily". Do not add buffering
 * or a correction chunk to close it: that spends first-token latency on a gap
 * that has been accepted.
 *
 * Scoping matches the non-streaming path exactly: an agent alias and proxy mode
 * keep their label, and a run that has recorded no dispatch falls back to the
 * requested id.
 */
export function resolveActiveModelLabel(params: {
  requested: string;
  proxyMode?: boolean;
  /** The run context for the runId THIS chunk carries, not the stream's. */
  context: ActiveModelIdentity | undefined;
}): string {
  if (params.proxyMode || !requestNamesAModel(params.requested)) {
    return params.requested;
  }
  const model = params.context?.activeModel?.trim();
  if (!model) {
    return params.requested;
  }
  const provider = params.context?.activeProvider?.trim();
  return provider ? `${provider}/${model}` : model;
}
