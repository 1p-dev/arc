import type { StreamFn } from "@earendil-works/pi-agent-core";
import { HARNESS_RUN_HEADER, HARNESS_SESSION_HEADER } from "../../canon/wire-headers.js";
import { streamSimple } from "../pi-api-registry.js";
import { TEST_HARNESS_PROVIDER_ID } from "./catalog.js";

export type TestHarnessContext = { sessionKey?: string; runId?: string };

/**
 * The correlation headers the harness control plane keys scenarios and
 * captures by, for this model -- empty for any other provider.
 *
 * Exposed on its own because not every provider request goes through the
 * agent's stream function: the compactor dispatches directly from the
 * safeguard, and without these it could not be scripted or captured by
 * session, which is the whole basis of a compaction test against the harness.
 */
export function testHarnessContextHeaders(
  model: { provider: string },
  context: TestHarnessContext,
): Record<string, string> {
  if (model.provider !== TEST_HARNESS_PROVIDER_ID) {
    return {};
  }
  return {
    ...(context.sessionKey ? { [HARNESS_SESSION_HEADER]: context.sessionKey } : {}),
    ...(context.runId ? { [HARNESS_RUN_HEADER]: context.runId } : {}),
  };
}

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
        ...testHarnessContextHeaders(model, context),
      },
    });
  };
}
