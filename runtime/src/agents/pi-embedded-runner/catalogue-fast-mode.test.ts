import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Context, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { CURATED, curatedFastMode, recommendedModelForProvider, toModelEntry } from "../../catalog/curated-models.js";
import type { ResolvedRouterAccount } from "../providers/router-account-trace-check.js";
import { clearDiscoveredModelMetadata, setDiscoveredModelMetadata } from "../providers/router-feature-carry.js";
import { clearRouterManagementViews, setRouterManagementView } from "../providers/router-management-view.js";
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
  routerAccount?: ResolvedRouterAccount;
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
  void createCatalogueFastModeWrapper(
    underlying,
    params.enabled,
    params.routerAccount ? { routerAccount: params.routerAccount } : undefined,
  )(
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

  it("sends a sign-in turn at standard speed, since the sign-in answers fast mode with a 429", () => {
    expect(
      send({ provider: row.provider, id: row.id, api: row.api!, enabled: true, apiKey: SIGN_IN_TOKEN }).payload,
    ).toEqual({});
  });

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

describe("catalogue fast mode: router models via canonicalRef (sample shapes)", () => {
  const anthropicSpeedRow = Object.values(CURATED)
    .flat()
    .find((candidate) => candidate.fast?.kind === "speed")!;
  // pragma: allowlist nextline secret
  const CLIENT_KEY = "cliproxy-client-test-key";

  afterEach(() => {
    clearDiscoveredModelMetadata();
    clearRouterManagementViews();
  });

  function seedSampleRouterView(extraAccounts: Array<Record<string, unknown>> = []) {
    setRouterManagementView("cliproxy", {
      observedAt: Date.now(),
      accounts: [
        {
          ref: "ref-a1",
          type: "claude",
          signIn: true,
          prefix: "a1",
          disabled: false,
          unavailable: false,
          requiresSignIn: false,
          quotaBlocked: false,
          cooldowns: [],
          models: [{ id: anthropicSpeedRow.id }, { id: `a1/${anthropicSpeedRow.id}` }],
        },
        {
          ref: "ref-a6",
          type: "codex",
          signIn: true,
          plan: "plus",
          prefix: "a6",
          disabled: false,
          unavailable: false,
          requiresSignIn: false,
          quotaBlocked: false,
          cooldowns: [],
          models: [{ id: API_SOL }, { id: `a6/${API_SOL}` }],
        },
        ...(extraAccounts as never[]),
      ],
    });
  }

  it("sends service_tier=priority on a router Codex Responses model and skips non-Responses / unmapped rows", () => {
    seedSampleRouterView();
    // A CLIProxyAPI mapping (`gpt-6.2-sol` -> `openai/gpt-6.2-sol`).
    setDiscoveredModelMetadata("cliproxy", API_SOL, { canonicalRef: `openai/${API_SOL}` });

    const routed = send({
      provider: "cliproxy",
      id: API_SOL,
      api: "openai-responses",
      baseUrl: "http://127.0.0.1:8317/v1",
      enabled: true,
      apiKey: CLIENT_KEY,
      routerAccount: { route: { profileId: "cliproxy:a6", prefix: "a6" }, ref: "ref-a6" },
    });
    expect(routed.payload.service_tier).toBe("priority");

    // Explicit service_tier wins and fastMode=false stays untouched.
    expect(
      send({
        provider: "cliproxy",
        id: API_SOL,
        api: "openai-responses",
        enabled: true,
        payload: { service_tier: "flex" },
      }).payload.service_tier,
    ).toBe("flex");
    expect(
      send({
        provider: "cliproxy",
        id: API_SOL,
        api: "openai-responses",
        enabled: false,
      }).payload,
    ).toEqual({});

    // Chat Completions wire cannot carry Responses service_tier; unmapped models send nothing.
    expect(
      send({
        provider: "cliproxy",
        id: API_SOL,
        api: "openai-completions",
        enabled: true,
      }).payload,
    ).toEqual({});
    expect(
      send({
        provider: "cliproxy",
        id: "custom-unmapped-model",
        api: "openai-responses",
        enabled: true,
      }).payload,
    ).toEqual({});
  });

  it("suppresses Anthropic speed=fast on Claude OAuth sign-ins behind CLIProxyAPI but allows it on router API-key accounts", () => {
    setDiscoveredModelMetadata("cliproxy", anthropicSpeedRow.id, {
      canonicalRef: `${anthropicSpeedRow.provider}/${anthropicSpeedRow.id}`,
    });

    // Without a management view, a discovered router model fails closed so an uninspected Claude sign-in never hits 429.
    expect(
      send({
        provider: "cliproxy",
        id: anthropicSpeedRow.id,
        api: "anthropic-messages",
        enabled: true,
        apiKey: CLIENT_KEY,
      }).payload,
    ).toEqual({});

    // With a1 (Claude sign-in) and a9 (Anthropic API key) in the router view:
    seedSampleRouterView([
      {
        ref: "ref-a9",
        type: "anthropic",
        signIn: false,
        prefix: "a9",
        disabled: false,
        unavailable: false,
        requiresSignIn: false,
        quotaBlocked: false,
        cooldowns: [],
        models: [{ id: anthropicSpeedRow.id }, { id: `a9/${anthropicSpeedRow.id}` }],
      },
    ]);

    // Targeted Claude sign-in (a1) via routerAccount OR via stream auth profile id -> suppressed.
    expect(
      send({
        provider: "cliproxy",
        id: anthropicSpeedRow.id,
        api: "anthropic-messages",
        enabled: true,
        apiKey: CLIENT_KEY,
        routerAccount: { route: { profileId: "cliproxy:a1", prefix: "a1" }, ref: "ref-a1" },
      }).payload,
    ).toEqual({});
    expect(
      send({
        provider: "cliproxy",
        id: anthropicSpeedRow.id,
        api: "anthropic-messages",
        enabled: true,
        apiKey: CLIENT_KEY,
        authProfileId: "cliproxy:a1",
      }).payload,
    ).toEqual({});

    // Targeted Anthropic API-key account behind the router (a9) -> sends speed=fast.
    expect(
      send({
        provider: "cliproxy",
        id: anthropicSpeedRow.id,
        api: "anthropic-messages",
        enabled: true,
        apiKey: CLIENT_KEY,
        routerAccount: { route: { profileId: "cliproxy:a9", prefix: "a9" }, ref: "ref-a9" },
      }).payload,
    ).toEqual({ speed: "fast" });

    // Pooled turn over mixed sign-in + API key -> suppressed to protect the sign-in from 429 cooldown.
    expect(
      send({
        provider: "cliproxy",
        id: anthropicSpeedRow.id,
        api: "anthropic-messages",
        enabled: true,
        apiKey: CLIENT_KEY,
      }).payload,
    ).toEqual({});

    // Pooled turn when every active serving router account is an API key -> sends speed=fast.
    setRouterManagementView("cliproxy", {
      observedAt: Date.now(),
      accounts: [
        {
          ref: "ref-a9",
          type: "anthropic",
          signIn: false,
          prefix: "a9",
          disabled: false,
          unavailable: false,
          requiresSignIn: false,
          quotaBlocked: false,
          cooldowns: [],
          models: [{ id: anthropicSpeedRow.id }, { id: `a9/${anthropicSpeedRow.id}` }],
        },
      ],
    });
    expect(
      send({
        provider: "cliproxy",
        id: anthropicSpeedRow.id,
        api: "anthropic-messages",
        enabled: true,
        apiKey: CLIENT_KEY,
      }).payload,
    ).toEqual({ speed: "fast" });
  });

  it("leaves direct openai-codex, openai, and anthropic fast-mode behavior unchanged when router state is present", () => {
    seedSampleRouterView();
    setDiscoveredModelMetadata("cliproxy", API_SOL, { canonicalRef: `openai/${API_SOL}` });
    setDiscoveredModelMetadata("cliproxy", anthropicSpeedRow.id, {
      canonicalRef: `${anthropicSpeedRow.provider}/${anthropicSpeedRow.id}`,
    });

    // pragma: allowlist nextline secret
    const SIGN_IN_TOKEN = "sk-ant-oat01-test-token"; // secret-scan-ok: inert test token
    // pragma: allowlist nextline secret
    const API_KEY = "sk-ant-api03-test-key"; // secret-scan-ok: inert test key

    expect(
      send({ provider: "openai-codex", id: CODEX_SOL, api: "openai-codex-responses", enabled: true }).payload
        .service_tier,
    ).toBe("priority");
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
    expect(
      send({
        provider: anthropicSpeedRow.provider,
        id: anthropicSpeedRow.id,
        api: anthropicSpeedRow.api!,
        enabled: true,
        apiKey: API_KEY,
      }).payload,
    ).toEqual({ speed: "fast" });
    expect(
      send({
        provider: anthropicSpeedRow.provider,
        id: anthropicSpeedRow.id,
        api: anthropicSpeedRow.api!,
        enabled: true,
        apiKey: SIGN_IN_TOKEN,
      }).payload,
    ).toEqual({});
  });
});
