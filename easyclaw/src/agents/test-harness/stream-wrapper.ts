import type { StreamFn } from "@earendil-works/pi-agent-core";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { TEST_HARNESS_PROVIDER_ID } from "./catalog.js";

export function createTestHarnessContextWrapper(
  baseStreamFn: StreamFn | undefined,
  context: { sessionKey?: string; runId: string },
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, messages, options) => {
    if (model.provider !== TEST_HARNESS_PROVIDER_ID) {
      return underlying(model, messages, options);
    }
    return underlying(model, messages, {
      ...options,
      headers: {
        ...options?.headers,
        ...(context.sessionKey ? { "x-easy-harness-session": context.sessionKey } : {}),
        "x-easy-harness-run": context.runId,
      },
    });
  };
}
