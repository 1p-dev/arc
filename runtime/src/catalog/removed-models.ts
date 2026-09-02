// Withdrawn models -- the "remove list".
//
// When a provider retires a model id (it no longer resolves at all, e.g. OpenAI
// pulling GPT-5.3 Codex from the Codex/ChatGPT subscription), add a pattern
// here. The boot-time model-routing scan (`model-routing-check.ts`) strips any
// config or per-agent pin matching one of these from openclaw.json: the value
// is REMOVED, not replaced -- a stale scalar slot is deleted so the resolver
// falls back to the system default, and a fallback-array entry is dropped.
//
// This is deliberately distinct from curated-list staleness (a model that's
// merely superseded but still resolvable, which the scanner repoints to the
// provider flagship). A withdrawn model has no working replacement on that
// provider, so the honest action is to drop the pin rather than substitute a
// different model the operator never chose.
//
// Patterns are tested against the full `<provider>/<id>` ref AND a bare `<id>`,
// so both `openai-codex/gpt-5.3-codex` and `gpt-5.3-codex` match. Anchor the
// end (`$`) so a pattern for a base id doesn't also catch unrelated suffixed
// variants unless you intend it to.

export const REMOVED_MODEL_PATTERNS: readonly RegExp[] = [
  // OpenAI withdrew GPT-5.3 Codex; it no longer resolves on a Codex/ChatGPT
  // subscription. (Legacy `gpt-5.3-codex-spark` etc. are handled by ordinary
  // curated-list staleness, not this list.)
  /(?:^|\/)gpt-5[.-]3-codex$/i,
  // gpt-5.5-codex / gpt-5.4-codex were briefly curated (2026-06-12) but do
  // NOT resolve for ChatGPT-subscription accounts on the Codex surface. The
  // inject step had already written them into deployed configs; this strips
  // those rows (and any pins) at boot.
  /(?:^|\/)gpt-5[.-][45]-codex$/i,
  // Google shut down the two preview image ids on 2026-06-25 after releasing
  // stable replacements. Keep these provider-qualified so an unrelated custom
  // provider cannot lose a coincidentally named model.
  /^google\/gemini-3\.1-flash-image-preview$/i,
  /^google\/gemini-3-pro-image-preview$/i,
  // Ollama Cloud retired qwen3-next and qwen3-vl on 2026-06-16. The remaining
  // three ids retire on 2026-07-15. Provider qualification is essential: the
  // same ids can still be valid on a user's local Ollama server.
  /^cloud-ollama\/(?:qwen3-next:80b|qwen3-vl:235b|qwen3-coder:480b|devstral-2:123b|gemini-3-flash-preview)$/i,
  // Moonshot discontinued the kimi-k2-* preview series on 2026-05-25 and
  // kimi-latest / kimi-thinking-preview earlier; none resolve on the platform
  // any more (replacement: kimi-k3). Provider-qualified so Kimi-named models on
  // other surfaces (Ollama Cloud, Venice, ModelStudio, volc) are untouched.
  // NOTE: kimi-k2.5 and the moonshot-v1 series still resolve for existing users
  // until the 2026-08-31 sunset -- add them here after that date.
  /^moonshot\/(?:kimi-k2-0711-preview|kimi-k2-0905-preview|kimi-k2-turbo-preview|kimi-k2-turbo|kimi-k2-thinking|kimi-k2-thinking-turbo|kimi-latest|kimi-thinking-preview)$/i,
];

/** True if `modelRef` (a `<provider>/<id>` ref or bare id) names a withdrawn model. */
export function isRemovedModel(modelRef: string): boolean {
  const ref = modelRef.trim();
  return REMOVED_MODEL_PATTERNS.some((re) => re.test(ref));
}
