// Mirror the real module's prompt helpers (model-fallback.ts) so callers that
// import them alongside runWithModelFallback keep working under the mock.
export const FALLBACK_RETRY_PROMPT =
  "Continue where you left off. The previous model attempt failed or timed out.";

export function isPrePromptFailoverError(_error: unknown): boolean {
  return false;
}

export function resolveFallbackRetryPrompt(params: {
  body: string;
  isFallbackRetry: boolean;
}): string {
  return params.isFallbackRetry ? FALLBACK_RETRY_PROMPT : params.body;
}

export async function runWithModelFallback(params: {
  provider: string;
  model: string;
  run: (
    provider: string,
    model: string,
    options?: { allowTransientCooldownProbe?: boolean },
  ) => Promise<unknown>;
}) {
  return {
    result: await params.run(params.provider, params.model),
    provider: params.provider,
    model: params.model,
  };
}
