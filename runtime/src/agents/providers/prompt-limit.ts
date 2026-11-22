import { isGitHubCopilotProvider } from "./github-copilot-api.js";

/**
 * Whether a provider's catalogue rows give the prompt limit alone as the context window: its API limits a request's
 * prompt and its output separately (GitHub Copilot's model list: a prompt limit per pricing tier and an output limit).
 * Every other row's window holds the prompt and the output together.
 */
const windowIsPromptLimit = (provider: string) => isGitHubCopilotProvider(provider);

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
  if (windowIsPromptLimit(provider)) {
    return window;
  }
  const output = model.maxTokens ?? 0;
  return window > output ? window - output : undefined;
}
