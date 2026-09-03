let nextRunOptions: { allowTransientCooldownProbe?: boolean; signal?: AbortSignal } | undefined;

export function setNextModelFallbackRunOptionsForTest(
  options: { allowTransientCooldownProbe?: boolean; signal?: AbortSignal } | undefined,
): void {
  nextRunOptions = options;
}

export function resetModelFallbackMockForTest(): void {
  nextRunOptions = undefined;
}

export function resolveSessionActiveModelCandidate(
  entry:
    | {
        modelProvider?: string;
        model?: string;
      }
    | null
    | undefined,
): { provider: string; model: string } | undefined {
  const provider = entry?.modelProvider?.trim();
  const model = entry?.model?.trim();
  return provider && model ? { provider, model } : undefined;
}

export function combineModelFallbackAbortSignals(
  callerSignal: AbortSignal | undefined,
  candidateSignal: AbortSignal | undefined,
): AbortSignal | undefined {
  if (!candidateSignal) {
    return callerSignal;
  }
  if (!callerSignal) {
    return candidateSignal;
  }
  return AbortSignal.any([callerSignal, candidateSignal]);
}

export async function runWithModelFallback(params: {
  provider: string;
  model: string;
  run: (
    provider: string,
    model: string,
    options?: { allowTransientCooldownProbe?: boolean; signal?: AbortSignal },
  ) => Promise<unknown>;
}) {
  const options = nextRunOptions;
  nextRunOptions = undefined;
  return {
    result: await params.run(params.provider, params.model, options),
    provider: params.provider,
    model: params.model,
  };
}
