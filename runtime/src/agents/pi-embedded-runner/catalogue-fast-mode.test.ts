import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Context, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import type { AccountKind } from "../../canon/account-kind.js";
import { CURATED, curatedFastMode, recommendedModelForProvider, toModelEntry } from "../../catalog/curated-models.js";
import { withStreamAuthProfileId } from "../providers/served-model-capture.js";
import { createCatalogueFastModeWrapper } from "./catalogue-fast-mode.js";

// Real catalogue rows, read rather than named where possible: the wrapper's
// whole contract is "do what the row declares".
const CODEX_SOL = recommendedModelForProvider("codex")!;
const API_SOL = recommendedModelForProvider("openai")!;

function send(params: {
  provider: string;
  id: string;
  api: string;
  baseUrl?: string;
  enabled: boolean;
  payload?: Record<string, unknown>;
  apiKey?: string;
  accountKind?: AccountKind;
  profileId?: string;
  authProfileId?: string;
}): { payload: Record<string, unknown>; modelId: string } {
  const payload = params.payload ?? {};
  let modelId = "";
  const underlying: StreamFn = (model, _context, options) => {
    modelId = model.id;
    options?.onPayload?.(payload, model);
    return {} as ReturnType<StreamFn>;
  };
  const baseOptions = params.apiKey ? { apiKey: params.apiKey } : {}; // secret-scan-ok: test fixture option
  const callOptions = params.authProfileId ? withStreamAuthProfileId(baseOptions, params.authProfileId) : baseOptions;
  const fastOpts =
    params.accountKind !== undefined || params.profileId !== undefined
      ? {
          ...(params.accountKind !== undefined ? { accountKind: params.accountKind } : {}),
          ...(params.profileId !== undefined ? { profileId: params.profileId } : {}),
        }
      : undefined;
  void createCatalogueFastModeWrapper(underlying, params.enabled, fastOpts)(
    { provider: params.provider, id: params.id, api: params.api, baseUrl: params.baseUrl } as Model<"openai-responses">,
    { messages: [] } as Context,
    callOptions,
  );
  return { payload, modelId };
}

describe("catalogue fast mode", () => {
  it("sends the priority tier on the ChatGPT subscription", () => {
    const { payload } = send({ provider: "openai-codex", id: CODEX_SOL, api: "openai-codex-responses", enabled: true });
    expect(payload.service_tier).toBe("priority");
  });

  it("sends the priority tier on the public OpenAI API, and not to a proxy", () => {
    expect(
      send({
        provider: "openai",
        id: API_SOL,
        api: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        enabled: true,
      }).payload.service_tier,
    ).toBe("priority");
    expect(
      send({
        provider: "openai",
        id: API_SOL,
        api: "openai-responses",
        baseUrl: "https://proxy.example/v1",
        enabled: true,
      }).payload.service_tier,
    ).toBeUndefined();
  });

  it("changes nothing else: effort and verbosity stay the chat's own", () => {
    const { payload } = send({
      provider: "openai-codex",
      id: CODEX_SOL,
      api: "openai-codex-responses",
      enabled: true,
      payload: { reasoning: { effort: "high" }, text: { verbosity: "medium" } },
    });
    expect(payload).toEqual({ reasoning: { effort: "high" }, text: { verbosity: "medium" }, service_tier: "priority" });
  });

  it("leaves an explicit service tier alone", () => {
    const { payload } = send({
      provider: "openai-codex",
      id: CODEX_SOL,
      api: "openai-codex-responses",
      enabled: true,
      payload: { service_tier: "flex" },
    });
    expect(payload.service_tier).toBe("flex");
  });

  it("does nothing when fast mode is off, or for a row with no fast mechanism", () => {
    expect(
      send({ provider: "openai-codex", id: CODEX_SOL, api: "openai-codex-responses", enabled: false }).payload,
    ).toEqual({});
    const noFast = CURATED.anthropic.find((row) => !row.fast)!;
    expect(send({ provider: "anthropic", id: noFast.id, api: "anthropic-messages", enabled: true }).payload).toEqual(
      {},
    );
    expect(send({ provider: "custom-proxy", id: "anything", api: "openai-responses", enabled: true }).payload).toEqual(
      {},
    );
  });
});

describe("catalogue fast mode: Anthropic's speed", () => {
  const row = Object.values(CURATED)
    .flat()
    .find((candidate) => candidate.fast?.kind === "speed")!;
  // pragma: allowlist nextline secret
  const SIGN_IN_TOKEN = "sk-ant-oat01-test-token";
  // pragma: allowlist nextline secret
  const API_KEY = "sk-ant-api03-test-key";

  it("asks for fast speed with an API key", () => {
    const sent = send({ provider: row.provider, id: row.id, api: row.api!, enabled: true, apiKey: API_KEY });
    expect(sent.payload).toEqual({ speed: "fast" });
    expect(sent.modelId).toBe(row.id);
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "sends a sign-in turn at standard speed, since the sign-in answers fast mode with a 429",
    () => {
      expect(
        send({ provider: row.provider, id: row.id, api: row.api!, enabled: true, apiKey: SIGN_IN_TOKEN }).payload,
      ).toEqual({});
    },
  );

  it("leaves an explicit speed alone, and sends none when fast mode is off", () => {
    expect(
      send({
        provider: row.provider,
        id: row.id,
        api: row.api!,
        enabled: true,
        apiKey: API_KEY,
        payload: { speed: "standard" },
      }).payload,
    ).toEqual({ speed: "standard" });
    expect(
      send({ provider: row.provider, id: row.id, api: row.api!, enabled: false, apiKey: API_KEY }).payload,
    ).toEqual({});
  });
});

describe("catalogue fast mode declarations", () => {
  const rows = Object.values(CURATED).flat();

  it("shows the fast toggle exactly where a row declares a mechanism", () => {
    for (const row of rows) {
      expect({ row: `${row.provider}/${row.id}`, toggle: toModelEntry(row).effort?.toggles?.fast === true }).toEqual({
        row: `${row.provider}/${row.id}`,
        toggle: row.fast !== undefined,
      });
    }
  });

  it("never authors the toggle by hand", () => {
    for (const row of rows) {
      expect(row.effort?.toggles?.fast, `${row.provider}/${row.id}`).toBeUndefined();
    }
  });

  it("declares a service tier only on a Responses API row, and a model id that differs from the row's own", () => {
    for (const row of rows) {
      if (row.fast?.kind === "service-tier") {
        expect(["openai-responses", "openai-codex-responses"], `${row.provider}/${row.id}`).toContain(row.api);
      }
      if (row.fast?.kind === "model-id") {
        expect(row.fast.id, `${row.provider}/${row.id}`).not.toBe(row.id);
      }
      if (row.fast?.kind === "speed") {
        expect(row.api, `${row.provider}/${row.id}`).toBe("anthropic-messages");
      }
    }
  });

  it("resolves a dated snapshot to its row's mechanism", () => {
    expect(curatedFastMode("openai", `${API_SOL}-2026-09-22`)).toEqual(curatedFastMode("openai", API_SOL));
  });
});

describe("catalogue fast mode: canon accountKind for direct and via accounts (D-1203)", () => {
  const anthropicSpeedRow = Object.values(CURATED)
    .flat()
    .find((candidate) => candidate.fast?.kind === "speed")!;
  // pragma: allowlist nextline secret
  const CLIENT_KEY = "cliproxy-client-test-key";

  afterEach(() => {
    // No adapter snapshot or discovered-model-metadata side effects to clean up.
  });

  it("sends service_tier=priority for Codex subscriptions (direct or via router Responses wire)", () => {
    const viaCodex = send({
      provider: "openai-codex",
      id: CODEX_SOL,
      api: "openai-responses",
      baseUrl: "http://127.0.0.1:8317/v1",
      enabled: true,
      apiKey: CLIENT_KEY,
      accountKind: "subscription",
      authProfileId: "openai-codex:via:cliproxy:a6",
    });
    expect(viaCodex.payload.service_tier).toBe("priority");

    // Non-Responses wire never adds service_tier.
    expect(
      send({
        provider: "openai-codex",
        id: CODEX_SOL,
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:8317/v1",
        enabled: true,
        apiKey: CLIENT_KEY,
        accountKind: "subscription",
      }).payload,
    ).toEqual({});
  });

  it("turns off Anthropic speed=fast for subscription accounts (direct or via) and allows it for api accounts", () => {
    // Anthropic subscription (direct or via router) -> off.
    expect(
      send({
        provider: anthropicSpeedRow.provider,
        id: anthropicSpeedRow.id,
        api: "anthropic-messages",
        baseUrl: "http://127.0.0.1:8317",
        enabled: true,
        apiKey: CLIENT_KEY,
        accountKind: "subscription",
        authProfileId: "anthropic:via:cliproxy:a1",
      }).payload,
    ).toEqual({});

    // Anthropic API key (direct or via router) -> on.
    expect(
      send({
        provider: anthropicSpeedRow.provider,
        id: anthropicSpeedRow.id,
        api: "anthropic-messages",
        baseUrl: "http://127.0.0.1:8317",
        enabled: true,
        apiKey: CLIENT_KEY,
        accountKind: "api",
        authProfileId: "anthropic:via:cliproxy:a9",
      }).payload,
    ).toEqual({ speed: "fast" });
  });
});
