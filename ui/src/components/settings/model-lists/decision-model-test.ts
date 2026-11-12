import type { GatewayClient } from "@/gateway/client";
import type { ModelTestState } from "./ModelTestLine";

/**
 * The Test button on Admin > Decision Models: `judge.probe` sends one real
 * yes-or-no question to the model and answers either its reply and time, or
 * why it could not answer. This turns that answer into what a card shows.
 */

type ProbeResult =
  | { ok: true; model: string; latencyMs: number; yes: number }
  | { ok: false; kind: string; message: string; latencyMs: number };

/** What each failure kind means to the person reading it, in plain words. */
const FAILURE_TITLES: Record<string, string> = {
  auth: "The key was refused",
  account: "The account can't use this model",
  transient: "Not answering right now",
  bad_response: "The answer could not be read",
  invalid_request: "The request was refused",
  not_connected: "Not connected",
};

/** "Said yes (98%)": the model's own probability that the test statement is true, which it is. */
function answerText(yes: number): string {
  const percent = Math.round(Math.min(1, Math.max(0, yes)) * 100);
  return yes >= 0.5 ? `Said yes (${percent}%)` : `Said no (${100 - percent}%)`;
}

function failed(title: string, message: string, kind?: string): ModelTestState {
  return { status: "fail", title, message, ...(kind ? { kind } : {}) };
}

export async function testDecisionModel(
  gateway: GatewayClient,
  provider: string,
  model: string,
): Promise<ModelTestState> {
  try {
    const response = (await gateway.request("judge.probe", { provider, model })) as {
      ok: boolean;
      payload?: { result?: ProbeResult };
      error?: { message?: string };
    };
    if (!response.ok) {
      return failed("The test could not run", response.error?.message ?? "The runtime refused it.");
    }
    const result = response.payload?.result;
    if (!result) {
      return failed("The test could not run", "The runtime sent no result.");
    }
    // `=== false`: this project's compiler does not narrow a union on a bare truthiness test.
    if (result.ok === false) {
      return failed(FAILURE_TITLES[result.kind] ?? "The test failed", result.message, result.kind);
    }
    return { status: "ok", model: result.model, latencyMs: result.latencyMs, answer: answerText(result.yes) };
  } catch (err) {
    return failed("The test could not run", err instanceof Error ? err.message : String(err));
  }
}
