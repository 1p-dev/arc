import type { GatewayClient } from "@/gateway/client";
import type { ModelTestState } from "./ModelTestLine";
import { failedTest, runModelTest } from "./model-test";

/**
 * The Test button on Admin > Embedding Models: `embedding.probe` sends one tiny
 * embedding request to the model on its provider's connection and answers
 * either the model, the vector's length and the time, or why it could not
 * embed. This turns that answer into what a card shows.
 */

type ProbeResult =
  | { ok: true; model: string; dimensions: number; latencyMs: number }
  | { ok: false; kind: string; message: string; latencyMs: number };

/**
 * The provider's connection is what is missing (not connected, switched off,
 * no account that can serve, a sign-in where an API key is needed): the
 * runtime's own sentence says which and where to fix it, under the same words
 * as the page's health line.
 */
const CONNECTION_TITLE = "Can't embed right now";

const FAILURE_TITLES: Record<string, string> = {
  "not-connected": CONNECTION_TITLE,
  "switched-off": CONNECTION_TITLE,
  unavailable: CONNECTION_TITLE,
  "needs-api-key": CONNECTION_TITLE,
  "does-not-embed": CONNECTION_TITLE,
  auth: "The key was refused",
  timeout: "Not answering right now",
  failed: "The test failed",
};

export function testEmbeddingModel(gateway: GatewayClient, provider: string, model: string): Promise<ModelTestState> {
  return runModelTest<ProbeResult>(gateway, "embedding.probe", { provider, model }, (result) =>
    // `=== false`: this project's compiler does not narrow a union on a bare truthiness test.
    result.ok === false
      ? failedTest(FAILURE_TITLES[result.kind] ?? "The test failed", result.message, result.kind)
      : {
          status: "ok",
          model: result.model,
          latencyMs: result.latencyMs,
          answer: `${result.dimensions.toLocaleString("en-GB")} dimensions`,
        },
  );
}
