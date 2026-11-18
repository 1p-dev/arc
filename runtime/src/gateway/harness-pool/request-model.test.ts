import { afterEach, describe, expect, it } from "vitest";
import {
  holdHarnessSessionKey,
  resetHarnessSessionKeysForTests,
} from "../../seat-keys/harness-session-registry.js";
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
