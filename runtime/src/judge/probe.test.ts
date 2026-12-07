import { describe, expect, it, vi } from "vitest";
import { currentTurnUseScope, runInTurnUseScope } from "../agents/turn-use-scope.js";
import { probeJudgementModel } from "./probe.js";
import type { JudgeServiceDeps } from "./service.js";
import { JudgementError, type JudgementAdapter } from "./types.js";

const KEY = "sk-probe-0123456789abcdefghij"; // secret-scan-ok: a made-up key, struck out by the code under test

function adapter(provider: string, overrides: Partial<JudgementAdapter> = {}): JudgementAdapter {
  return {
    provider,
    supports: ["choice", "score", "noul"],
    judge: vi.fn(async ({ model }) => ({ model, answers: { probe: { type: "noul" as const, noul: 0.98 } } })),
    ...overrides,
  };
}

function deps(overrides: Partial<JudgeServiceDeps> = {}): JudgeServiceDeps {
  let clock = 0;
  return {
    chain: () => ["typesafe/jev-1.13.0", "openai/gpt-6-luna"],
    adapters: [adapter("typesafe"), adapter("openai")],
    isConnected: () => true,
    isSwitchedOff: () => false,
    resolveApiKey: async () => KEY,
    resolveBaseUrl: () => "https://api.example.com/v1",
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => (clock += 10),
    ...overrides,
  };
}

describe("probeJudgementModel", () => {
  it("makes one noul call to the named model and reports the answer and the latency", async () => {
    const judgeSpy = vi.fn(async ({ model }: { model: string }) => ({
      model,
      answers: { probe: { type: "noul" as const, noul: 0.98 } },
    }));
    const result = await probeJudgementModel(
      { provider: "typesafe", model: "jev-1.13.0" },
      deps({ adapters: [adapter("typesafe", { judge: judgeSpy })] }),
    );
    expect(result).toMatchObject({ ok: true, provider: "typesafe", model: "jev-1.13.0", yes: 0.98 });
    expect(typeof (result as { latencyMs: number }).latencyMs).toBe("number");
    expect(judgeSpy).toHaveBeenCalledTimes(1);
    const sent = judgeSpy.mock.calls[0][0] as unknown as { questions: Record<string, { type: string }> };
    expect(Object.values(sent.questions).map((question) => question.type)).toEqual(["noul"]);
  });

  it("tests the model for no turn: the operator's own Test, even when reached from inside an outsider's run (T-1207)", async () => {
    let seen: unknown = "not asked";
    const result = await runInTurnUseScope({ unattended: false, outside: true }, () =>
      probeJudgementModel(
        { provider: "typesafe", model: "jev-1.13.0" },
        deps({
          resolveApiKey: async () => {
            seen = currentTurnUseScope();
            return KEY;
          },
        }),
      ),
    );
    expect(result).toMatchObject({ ok: true });
    expect(seen).toEqual({ unattended: false, outside: false });
  });

  it("sends the id the judge would send for the row, as it does for the operator's pick", async () => {
    const judgeSpy = vi.fn(async ({ model }: { model: string }) => ({
      model,
      answers: { probe: { type: "noul" as const, noul: 0.9 } },
    }));
    await probeJudgementModel(
      { provider: "typesafe", model: "jev-old" },
      deps({
        adapters: [adapter("typesafe", { judge: judgeSpy })],
        dispatchModelId: (_provider, model) => (model === "jev-old" ? "jev-1.13.0" : model),
      }),
    );
    expect(judgeSpy.mock.calls[0][0]).toMatchObject({ model: "jev-1.13.0" });
  });

  it("reports an auth failure with the provider's message and never the key or a key in an address", async () => {
    const result = await probeJudgementModel(
      { provider: "typesafe", model: "jev-1.13.0" },
      deps({
        adapters: [
          adapter("typesafe", {
            judge: async () => {
              throw new JudgementError(
                "auth",
                `Incorrect API key provided: ${KEY}. Request to https://api.example.com/v1/decisions?key=${KEY}#h=abc123 failed`,
                401,
              );
            },
          }),
        ],
      }),
    );
    expect(result).toMatchObject({ ok: false, provider: "typesafe", model: "jev-1.13.0", kind: "auth" });
    const text = JSON.stringify(result);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain("key=");
    expect(text).not.toContain("abc123");
    expect(text).toContain("Incorrect API key provided");
    expect(text).toContain("https://api.example.com/v1/decisions");
  });

  it("strikes the key out of an error that is not a judgement error, which the judge calls transient", async () => {
    const result = await probeJudgementModel(
      { provider: "typesafe", model: "jev-1.13.0" },
      deps({
        adapters: [
          adapter("typesafe", {
            judge: async () => {
              throw new Error(`Headers.append: ${KEY} is an invalid header value`);
            },
          }),
        ],
      }),
    );
    expect(result).toMatchObject({ ok: false, kind: "transient" });
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(JSON.stringify(result)).toContain("[key] is an invalid header value");
  });

  it("calls a failure outside the judge's own errors unknown, and still shows its message", async () => {
    const result = await probeJudgementModel(
      { provider: "typesafe", model: "jev-1.13.0" },
      deps({
        resolveApiKey: async () => {
          throw new Error("the vault is locked");
        },
      }),
    );
    expect(result).toMatchObject({ ok: false, kind: "unknown", message: "the vault is locked" });
  });

  it("keeps each failure kind as the judge named it", async () => {
    for (const kind of ["account", "transient", "bad_response", "invalid_request"] as const) {
      const result = await probeJudgementModel(
        { provider: "typesafe", model: "jev-1.13.0" },
        deps({
          adapters: [
            adapter("typesafe", {
              judge: async () => {
                throw new JudgementError(kind, `${kind} from the provider`);
              },
            }),
          ],
        }),
      );
      expect(result).toMatchObject({ ok: false, kind, message: `${kind} from the provider` });
    }
  });

  it("makes one attempt: a transient failure is not retried, and the other providers are not asked", async () => {
    const failing = vi.fn(async () => {
      throw new JudgementError("transient", "the provider is busy", 503);
    });
    const other = vi.fn();
    const result = await probeJudgementModel(
      { provider: "typesafe", model: "jev-1.13.0" },
      deps({ adapters: [adapter("typesafe", { judge: failing }), adapter("openai", { judge: other })] }),
    );
    expect(result).toMatchObject({ ok: false, kind: "transient" });
    expect(failing).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();
  });

  it("does not fall back to another model when this one's key is refused", async () => {
    const other = vi.fn();
    const result = await probeJudgementModel(
      { provider: "typesafe", model: "jev-1.13.0" },
      deps({
        adapters: [
          adapter("typesafe", {
            judge: async () => {
              throw new JudgementError("auth", "refused", 401);
            },
          }),
          adapter("openai", { judge: other }),
        ],
      }),
    );
    expect(result).toMatchObject({ ok: false, provider: "typesafe", kind: "auth" });
    expect(other).not.toHaveBeenCalled();
  });

  it("says a provider that is not connected is not usable, without calling anything", async () => {
    const judgeSpy = vi.fn();
    const result = await probeJudgementModel(
      { provider: "openai", model: "gpt-6-luna" },
      deps({
        adapters: [adapter("typesafe"), adapter("openai", { judge: judgeSpy })],
        isConnected: (provider) => provider !== "openai",
      }),
    );
    expect(result).toMatchObject({ ok: false, provider: "openai", model: "gpt-6-luna" });
    expect(judgeSpy).not.toHaveBeenCalled();
  });

  it("calls an answer that is not a yes-or-no a bad response", async () => {
    const result = await probeJudgementModel(
      { provider: "typesafe", model: "jev-1.13.0" },
      deps({
        adapters: [
          adapter("typesafe", {
            judge: async ({ model }) => ({ model, answers: {} }),
          }),
        ],
      }),
    );
    expect(result).toMatchObject({ ok: false, kind: "bad_response" });
  });
});
