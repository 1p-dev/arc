import { afterEach, describe, expect, it } from "vitest";
import { holdHarnessSessionKey, resetHarnessSessionKeysForTests } from "../../seat-keys/harness-session-registry.js";
import { ProtocolRequestError } from "../protocol-proxy-errors.js";
import type { ProtocolProxyModel } from "../protocol-proxy-inference.js";
import { resolveHarnessRequestModel } from "./request-model.js";

// The safety net on the OpenAI surface, chat completions and Responses alike (2026-11-18: Kimi Code, OpenCode and Pi
// speak chat completions, where a harness's unserved id was a 404): a harness session's key naming a model the
// endpoint does not serve, on the provider its session's model comes from, is served that model. Nothing else changes.

const SERVED = new Set(["kimi/kimi-for-coding", "kimi/k3"]);

function resolver(asked: string[]) {
  return async (request: unknown): Promise<ProtocolProxyModel> => {
    const model = String((request as { model?: unknown }).model);
    asked.push(model);
    if (!SERVED.has(model)) {
      throw new ProtocolRequestError(404, "Requested model is unavailable.");
    }
    return { id: model } as unknown as ProtocolProxyModel;
  };
}

function holdKimi(): void {
  holdHarnessSessionKey({
    keyId: "ak_kimi",
    sessionKey: "agent:kimi:acp:s1",
    harness: "kimi",
    access: {
      token: "ek_kimi", // secret-scan-ok: a test fixture
      endpoints: {},
      models: { main: "kimi-for-coding", provider: "kimi", served: [{ id: "kimi-for-coding", names: {} }] },
    },
  });
}

const caller = { keyId: "ak_kimi", sessionKey: "agent:kimi:acp:s1", harness: "kimi" };

afterEach(() => {
  resetHarnessSessionKeysForTests();
});

describe("a harness's key naming a model the endpoint does not serve", () => {
  it("is served its session's model on the same provider, and a served id as it named it", async () => {
    holdKimi();
    const asked: string[] = [];
    const request = { model: "kimi/kimi-k2-old" };
    const served = await resolveHarnessRequestModel({
      request,
      caller,
      keyId: "ak_kimi",
      cfg: undefined,
      resolve: resolver(asked),
    });

    expect(served.id).toBe("kimi/kimi-for-coding");
    expect(request.model).toBe("kimi/kimi-for-coding");
    expect(asked).toEqual(["kimi/kimi-k2-old", "kimi/kimi-for-coding"]);

    const named = await resolveHarnessRequestModel({
      request: { model: "kimi/k3" },
      caller,
      keyId: "ak_kimi",
      cfg: undefined,
      resolve: resolver([]),
    });
    expect(named.id).toBe("kimi/k3");
  });

  it("keeps its 404 for another provider's model, a key this gateway holds no session for, and a caller no harness is", async () => {
    holdKimi();
    const refused = (model: string, keyId: string, by = caller) =>
      resolveHarnessRequestModel({ request: { model }, caller: by, keyId, cfg: undefined, resolve: resolver([]) });

    await expect(refused("moonshot/kimi-k3", "ak_kimi")).rejects.toMatchObject({ status: 404 });
    await expect(refused("kimi/kimi-k2-old", "ak_other", { ...caller, keyId: "ak_other" })).rejects.toMatchObject({
      status: 404,
    });
    await expect(
      resolveHarnessRequestModel({
        request: { model: "kimi/kimi-k2-old" },
        caller: undefined,
        keyId: "ak_kimi",
        cfg: undefined,
        resolve: resolver([]),
      }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("is served the model the catalogue moved it to when that is served, else its session's", async () => {
    // Codex's thread title names its release's small model (codex-acp's TitleGenerator: `gpt-5.6-luna`), which the
    // catalogue moves to `gpt-6-luna` (openai-codex.jsonc, `superseded`).
    holdHarnessSessionKey({
      keyId: "ak_codex",
      sessionKey: "agent:codex:acp:s1",
      harness: "codex",
      access: {
        token: "ek_codex", // secret-scan-ok: a test fixture
        endpoints: {},
        models: { main: "gpt-6.2-sol", provider: "openai-codex", served: [{ id: "gpt-6.2-sol", names: {} }] },
      },
    });
    const codex = { keyId: "ak_codex", sessionKey: "agent:codex:acp:s1", harness: "codex" };
    const servedBy = (served: Set<string>, asked: string[]) => async (request: unknown) => {
      const model = String((request as { model?: unknown }).model);
      asked.push(model);
      if (!served.has(model)) {
        throw new ProtocolRequestError(404, "Requested model is unavailable.");
      }
      return { id: model } as unknown as ProtocolProxyModel;
    };

    const asked: string[] = [];
    const title = await resolveHarnessRequestModel({
      request: { model: "openai-codex/gpt-5.6-luna" },
      caller: codex,
      keyId: "ak_codex",
      cfg: undefined,
      resolve: servedBy(new Set(["openai-codex/gpt-6.2-sol", "openai-codex/gpt-6-luna"]), asked),
    });
    expect(title.id).toBe("openai-codex/gpt-6-luna");
    expect(asked).toEqual(["openai-codex/gpt-5.6-luna", "openai-codex/gpt-6-luna"]);

    const unserved: string[] = [];
    const fallback = await resolveHarnessRequestModel({
      request: { model: "openai-codex/gpt-5.6-luna" },
      caller: codex,
      keyId: "ak_codex",
      cfg: undefined,
      resolve: servedBy(new Set(["openai-codex/gpt-6.2-sol"]), unserved),
    });
    expect(fallback.id).toBe("openai-codex/gpt-6.2-sol");
    expect(unserved).toEqual(["openai-codex/gpt-5.6-luna", "openai-codex/gpt-6-luna", "openai-codex/gpt-6.2-sol"]);
  });

  it("is never served a successor dearer than its session's model, by their rows' prices", async () => {
    // On the OpenAI API the catalogue moves `gpt-5.5` to GPT-6 Sol ($2/$10): on a session the operator put on GPT-6
    // Luna ($0.10/$0.50) that would bill the dearer model, so the session's own serves it.
    holdHarnessSessionKey({
      keyId: "ak_codex_api",
      sessionKey: "agent:codex:acp:s2",
      harness: "codex",
      access: {
        token: "ek_codex_api", // secret-scan-ok: a test fixture
        endpoints: {},
        models: { main: "gpt-6-luna", provider: "openai", served: [{ id: "gpt-6-luna", names: {} }] },
      },
    });
    const asked: string[] = [];
    const served = await resolveHarnessRequestModel({
      request: { model: "openai/gpt-5.5" },
      caller: { keyId: "ak_codex_api", sessionKey: "agent:codex:acp:s2", harness: "codex" },
      keyId: "ak_codex_api",
      cfg: undefined,
      resolve: async (request) => {
        const model = String((request as { model?: unknown }).model);
        asked.push(model);
        if (!["openai/gpt-6-sol", "openai/gpt-6-luna"].includes(model)) {
          throw new ProtocolRequestError(404, "Requested model is unavailable.");
        }
        return { id: model } as unknown as ProtocolProxyModel;
      },
    });
    expect(served.id).toBe("openai/gpt-6-luna");
    expect(asked).toEqual(["openai/gpt-5.5", "openai/gpt-6-luna"]);
  });

  it("is never served a more powerful successor at the same price, as on a plan, where every row costs nothing", async () => {
    // On a ChatGPT plan Codex's memory consolidation names `gpt-5.6-terra`, which the catalogue moves to GPT-6 Sol
    // (power 8): on a session the operator put on GPT-6 Luna (power 6) that would spend the plan's quota faster.
    holdHarnessSessionKey({
      keyId: "ak_codex_luna",
      sessionKey: "agent:codex:acp:s3",
      harness: "codex",
      access: {
        token: "ek_codex_luna", // secret-scan-ok: a test fixture
        endpoints: {},
        models: { main: "gpt-6-luna", provider: "openai-codex", served: [{ id: "gpt-6-luna", names: {} }] },
      },
    });
    const asked: string[] = [];
    const served = await resolveHarnessRequestModel({
      request: { model: "openai-codex/gpt-5.6-terra" },
      caller: { keyId: "ak_codex_luna", sessionKey: "agent:codex:acp:s3", harness: "codex" },
      keyId: "ak_codex_luna",
      cfg: undefined,
      resolve: async (request) => {
        const model = String((request as { model?: unknown }).model);
        asked.push(model);
        if (!["openai-codex/gpt-6-sol", "openai-codex/gpt-6-luna"].includes(model)) {
          throw new ProtocolRequestError(404, "Requested model is unavailable.");
        }
        return { id: model } as unknown as ProtocolProxyModel;
      },
    });
    expect(served.id).toBe("openai-codex/gpt-6-luna");
    expect(asked).toEqual(["openai-codex/gpt-5.6-terra", "openai-codex/gpt-6-luna"]);
  });

  it("passes any other failure through untouched", async () => {
    holdKimi();
    const boom = new ProtocolRequestError(400, "Model must be an exact qualified provider/model id.");
    await expect(
      resolveHarnessRequestModel({
        request: { model: "kimi-for-coding" },
        caller,
        keyId: "ak_kimi",
        cfg: undefined,
        resolve: async () => {
          throw boom;
        },
      }),
    ).rejects.toBe(boom);
  });
});
