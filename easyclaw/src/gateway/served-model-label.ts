import { resolveAgentIdFromModel } from "./http-utils.js";

/**
 * Which model an OpenAI-compatible response should report.
 *
 * One owner for a fact that already has four correct consumers elsewhere in
 * the repo (`auto-reply/reply/agent-runner.ts`,
 * `auto-reply/reply/followup-runner.ts`, `agents/command/session-store.ts`,
 * `cron/isolated-agent/run.ts`), all of which answer "which model served
 * this" with `result.meta?.agentMeta?.model`. The HTTP surfaces answered it
 * with the caller's request string instead, so a caller could name
 * `openai-codex/gpt-5.6-luna`, be served by Opus after a fallback, and receive
 * HTTP 200 labeled with the model it asked for (#489).
 *
 * Three things make this less trivial than swapping one field.
 *
 * **Vocabulary.** `agentMeta` carries `provider` and `model` separately and
 * `model` is the BARE id (`echo-16k`), while a caller that names a model on
 * these surfaces writes it provider-qualified (`easy-dev-fake/echo-16k`).
 * Returning the bare id would change what the field means AND break
 * round-trip: a bare id has no `/`, so the next request is no longer
 * classified as a provider-qualified override and takes a different branch
 * entirely. The label is therefore composed back into the caller's
 * vocabulary.
 *
 * **Not every caller named a model.** `model: "agent:<id>"` (and its
 * `openclaw:<id>` / `openclaw/<id>` spellings) is an alias, and `proxy` is a
 * mode; neither claims a model id, so echoing what was asked for is correct
 * there and is left alone. The substitution is therefore scoped to a
 * PROVIDER-QUALIFIED id -- `<provider>/<model>` -- which is the only shape
 * where the caller unambiguously named a model. One rule serves both surfaces
 * even though they disagree about what `model` means: on
 * `/v1/chat/completions` a qualified id is a real model override, while on
 * `/v1/responses` it selects no agent and sets no model, so the caller's model
 * string is silently ignored by routing and echoed back at them -- the same
 * defect, one degree worse.
 *
 * A BARE id (`gpt-4`, `openclaw`) is deliberately left echoing for now. It
 * also names no agent and is also ignored by routing, so the same argument
 * applies, but widening the substitution to it would change what a large class
 * of generic callers sees, and that was not in the scope this landed under.
 * Recorded on #489 as an open question rather than decided here.
 *
 * **Only a completed run has one answer.** Deliberately NOT used on the
 * streaming paths: the role chunk is written on the first assistant delta,
 * before any result exists, and a turn can be continued on a SECOND model
 * after it has already produced output (`stripTrailingFailedAssistantMessages`
 * + `continueFailedTurn` in `agents/pi-embedded-runner/run/`), so no single
 * response-level label is honest for a streamed turn. Tracked separately; this
 * module answers only the unambiguous case.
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
 * Returns the requested string unchanged unless the caller named a
 * provider-qualified model AND the run reported which model served; then the
 * response says what actually served, in the caller's own vocabulary.
 */
export function resolveServedModelLabel(params: {
  /** Exactly what goes on the response today: the caller's string. */
  requested: string;
  /** Proxy mode never claims a model id; its label is the mode. */
  proxyMode?: boolean;
  /** The completed run result. */
  result: unknown;
}): string {
  if (params.proxyMode || !isProviderQualifiedModel(params.requested)) {
    return params.requested;
  }
  return formatServedModelLabel(readServedModelIdentity(params.result)) ?? params.requested;
}

/**
 * Did the caller name a model, rather than an agent or a mode? True only for
 * `<provider>/<model>` with both halves present, and never for the
 * `openclaw/<id>` agent spelling, which wears the same shape but selects an
 * agent.
 */
export function isProviderQualifiedModel(requested: string | undefined): boolean {
  const raw = requested?.trim() ?? "";
  if (!raw || resolveAgentIdFromModel(raw)) {
    return false;
  }
  const slash = raw.indexOf("/");
  return slash > 0 && raw.slice(slash + 1).trim().length > 0;
}
