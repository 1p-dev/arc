/**
 * Derive the true "current context occupancy" from a single raw provider usage
 * object = `input + cacheRead + cacheWrite` of ONE model call, tolerating the
 * snake_case alternates different providers emit.
 *
 * This mirrors the gateway's `normalizeUsage` + `derivePromptTokens`
 * (easyclaw/src/agents/usage.ts) but is inlined here because the plugin bundle
 * does not import the gateway's usage module.
 *
 * WHY this exists: the `llm_output` hook event carries a per-turn `usage` that
 * is the SUM across every sub-call of the agentic tool loop. With prompt
 * caching each sub-call re-reports the cached prefix in `cacheRead`, so summing
 * triple-counts it and balloons a ~357k context to ~1M on a 3-call turn -- which
 * then falsely pins the context gauge to 100%. The honest figure is the FINAL
 * sub-call's prompt only. The gateway now ships that as
 * `lastCallPromptTokens`; this helper is the rollout fallback that recomputes it
 * from the raw `lastAssistant.usage` for gateways that predate the field.
 *
 * Kept in its own dependency-free module so it can be unit-tested without
 * importing the hook wiring (which pulls in the flow-runtime dispatcher).
 */
export function derivePromptTokensFromRawUsage(raw: unknown): number {
  if (!raw || typeof raw !== "object") return 0;
  const u = raw as Record<string, any>;
  const num = (x: unknown): number =>
    typeof x === "number" && Number.isFinite(x) && x > 0 ? x : 0;
  const input = num(
    u.input ?? u.inputTokens ?? u.input_tokens ?? u.promptTokens ?? u.prompt_tokens,
  );
  const cacheRead = num(
    u.cacheRead ??
      u.cache_read ??
      u.cache_read_input_tokens ??
      u.cached_tokens ??
      u.prompt_tokens_details?.cached_tokens,
  );
  const cacheWrite = num(u.cacheWrite ?? u.cache_write ?? u.cache_creation_input_tokens);
  return input + cacheRead + cacheWrite;
}
