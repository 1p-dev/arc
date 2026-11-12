import type { StreamFn } from "@earendil-works/pi-agent-core";
import { HARNESS_RUN_HEADER, HARNESS_SESSION_HEADER } from "../../canon/wire-headers.js";
import { streamSimple } from "../pi-api-registry.js";
import { TEST_HARNESS_PROVIDER_ID, testHarnessCodexToken } from "./catalog.js";

export type TestHarnessContext = { sessionKey?: string; runId?: string };

type StreamOptions = NonNullable<Parameters<StreamFn>[2]>;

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

/**
 * What two of the harness's wires need from a request to reach it at all. The
 * AWS SDK speaks HTTP/2 unless told otherwise, and the harness speaks HTTP/1.1.
 * pi-ai's Codex adapter needs a key it can read an account id from, and tries a
 * WebSocket first, which the harness does not serve.
 */
export function testHarnessWireOptions(
  model: { provider: string; api: string },
  options: StreamOptions | undefined,
): Partial<StreamOptions> {
  if (model.provider !== TEST_HARNESS_PROVIDER_ID) {
    return {};
  }
  if (model.api === "bedrock-converse-stream") {
    return { env: { ...options?.env, AWS_BEDROCK_FORCE_HTTP1: "1" } };
  }
  if (model.api === "openai-codex-responses") {
    return { apiKey: testHarnessCodexToken(), transport: "sse" }; // secret-scan-ok: inert loopback fixture token
  }
  return {};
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
      ...testHarnessWireOptions(model, options),
      headers: {
        ...options?.headers,
        ...testHarnessContextHeaders(model, context),
      },
    });
  };
}
