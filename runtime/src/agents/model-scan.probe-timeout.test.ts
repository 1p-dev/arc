import { describe, expect, it, vi } from "vitest";
import { withFetchPreconnect } from "../test-utils/fetch-mock.js";

const complete = vi.hoisted(() => vi.fn());
vi.mock("./pi-api-registry.js", () => ({ complete, getEnvApiKey: () => undefined }));

const { scanOpenRouterModels } = await import("./model-scan.js");

/**
 * The scan's probe aborted its request at the deadline but then waited for the
 * provider to settle, so a provider that ignored the signal hung the scan. The
 * probe now runs under infra/timeout.ts, which races the abort.
 */
describe("scanOpenRouterModels probe deadline", () => {
  it("fails a probe whose provider ignores the abort, at the deadline, and aborts its request", async () => {
    let probeSignal: AbortSignal | undefined;
    complete.mockImplementation((_model: unknown, _context: unknown, options: { signal?: AbortSignal }) => {
      probeSignal = options.signal;
      return new Promise(() => {});
    });
    const fetchImpl = withFetchPreconnect(
      async () =>
        new Response(
          JSON.stringify({
            data: [
              {
                id: "acme/free:free",
                name: "Free",
                context_length: 8_192,
                supported_parameters: ["tools"],
                modality: "text",
                pricing: { prompt: "0", completion: "0" },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );

    const [result] = await scanOpenRouterModels({ fetchImpl, apiKey: "test-key", timeoutMs: 20 });

    expect(result?.tool).toMatchObject({ ok: false, error: "tool probe timed out after 20ms" });
    expect(probeSignal?.aborted).toBe(true);
  });
});
