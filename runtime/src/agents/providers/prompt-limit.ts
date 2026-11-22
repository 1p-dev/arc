import { GITHUB_COPILOT_PROVIDER_ID } from "./github-copilot-api.js";

/**
 * The providers whose catalogue rows give the prompt limit alone as the context window: their API limits a request's
 * prompt and its output separately (GitHub Copilot's model list: a prompt limit per pricing tier and an output limit).
 * Every other row's window holds the prompt and the output together.
 */
const WINDOW_IS_PROMPT_LIMIT: ReadonlySet<string> = new Set([GITHUB_COPILOT_PROVIDER_ID]);

/**
 * The most prompt tokens a request to a row may hold, for a client told its prompt limit (Copilot CLI's
 * `COPILOT_PROVIDER_MAX_PROMPT_TOKENS`): the window itself where the window is the prompt limit, else the window less
 * the output limit. Undefined when the row gives too little to say.
 */
export function promptTokenLimit(
  provider: string,
  model: { contextWindow?: number; maxTokens?: number },
): number | undefined {
  const window = model.contextWindow;
  if (!window || window <= 0) {
    return undefined;
  }
  if (WINDOW_IS_PROMPT_LIMIT.has(provider)) {
    return window;
  }
  const output = model.maxTokens ?? 0;
  return window > output ? window - output : undefined;
}
