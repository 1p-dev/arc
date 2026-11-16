/**
 * The name a person knows a model by, for the one line that says idle compaction is not available for it ("GPT doesn't
 * support it"): the family, not the provider or the version. Read from the model's id first, since a gateway serves
 * another vendor's models under its own provider (`openrouter` with `openai/gpt-5.5`), then from the provider where the
 * id says nothing (`openai-codex`, `google`, `xai`). Null when there is no familiar name, which the line says as "this model".
 *
 * Claude is left out on purpose: its cache lifetime is known on the routes that matter and "Claude doesn't support it"
 * would be untrue; a Claude route whose lifetime is not known reads as "this model" like any other without a name.
 */

/** The family names, in the order they are tried: a model id's words, matched at the start of a word. */
const FAMILIES_BY_MODEL: ReadonlyArray<readonly [RegExp, string]> = [
  [/(^|[^a-z0-9])(gpt|chatgpt|o[1-9](?![a-z0-9])|codex)/, "GPT"],
  [/(^|[^a-z0-9])gemini/, "Gemini"],
  [/(^|[^a-z0-9])gemma/, "Gemma"],
  [/(^|[^a-z0-9])grok/, "Grok"],
  [/(^|[^a-z0-9])(mistral|mixtral|ministral|codestral|devstral|magistral|voxtral|pixtral)/, "Mistral"],
  [/(^|[^a-z0-9])deepseek/, "DeepSeek"],
  [/(^|[^a-z0-9])(kimi|moonshot)/, "Kimi"],
  [/(^|[^a-z0-9])(glm|chatglm)/, "GLM"],
  [/(^|[^a-z0-9])(qwen|qwq)/, "Qwen"],
  [/(^|[^a-z0-9])minimax/, "MiniMax"],
  [/(^|[^a-z0-9])mimo/, "MiMo"],
  [/(^|[^a-z0-9])doubao/, "Doubao"],
  [/(^|[^a-z0-9])nemotron/, "Nemotron"],
  [/(^|[^a-z0-9])llama/, "Llama"],
];

/** The provider ids whose models are one family, for a model id that does not say. */
const FAMILY_BY_PROVIDER: Readonly<Record<string, string>> = {
  openai: "GPT",
  "openai-codex": "GPT",
  "azure-openai": "GPT",
  "azure-openai-responses": "GPT",
  google: "Gemini",
  "google-vertex": "Gemini",
  "google-gemini-cli": "Gemini",
  xai: "Grok",
  mistral: "Mistral",
  deepseek: "DeepSeek",
  moonshot: "Kimi",
  kimi: "Kimi",
  "kimi-coding": "Kimi",
  zai: "GLM",
  minimax: "MiniMax",
  "minimax-portal": "MiniMax",
  xiaomi: "MiMo",
  "xiaomi-token-plan": "MiMo",
};

/** The familiar name of a route's model, or null when there is none. */
export function modelFamilyName(route: { provider: string; model: string } | null | undefined): string | null {
  if (!route) return null;
  // The id without the vendor a gateway puts before it: `openai/gpt-5.5` is `gpt-5.5`.
  const id = route.model.trim().toLowerCase().split("/").pop() ?? "";
  for (const [pattern, name] of FAMILIES_BY_MODEL) {
    if (pattern.test(id)) return name;
  }
  if (/(^|[^a-z0-9])claude/.test(id)) return null;
  return FAMILY_BY_PROVIDER[route.provider.trim().toLowerCase()] ?? null;
}
