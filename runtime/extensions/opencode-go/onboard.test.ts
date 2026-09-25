import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Context, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { getKnownProvider } from "../../src/agents/providers/known-providers.js";
import { curatedEffortSpec, curatedProviderAccount } from "../../src/catalog/curated-models.js";
import { registerCuratedProviders } from "../../src/catalog/register-curated-providers.js";
import { installFixtureCatalogue, realCatalogue } from "../../test/helpers/models.js";
import {
  applyOpencodeGoConfig,
  applyOpencodeGoProviderConfig,
  OPENCODE_GO_PROVIDER_ID,
  opencodeGoDefaultModelRef,
} from "./onboard.js";
import { OPENCODE_SESSION_HEADER, wrapOpencodeStream } from "./stream.js";

const PROVIDER = OPENCODE_GO_PROVIDER_ID;
const BASE = "https://opencode.ai/zen/go";

function rows() {
  const found = realCatalogue.all().filter((model) => model.provider === PROVIDER);
  expect(found.length).toBeGreaterThan(0);
  return found;
}

function primaryOf(cfg: ReturnType<typeof applyOpencodeGoConfig>): string | undefined {
  const model = cfg.agents?.defaults?.model;
  return typeof model === "object" && model !== null ? model.primary : model;
}

function capturingRegistry() {
  const calls: Array<{ id: string; config: { baseUrl?: string; models?: Array<{ id: string; baseUrl?: string }> } }> =
    [];
  return {
    calls,
    registerProvider(id: string, config: (typeof calls)[number]["config"]) {
      calls.push({ id, config });
    },
  };
}

function send(
  row: { id: string; row: { api?: string } },
  thinkingLevel: Parameters<typeof wrapOpencodeStream>[1],
  payload: Record<string, unknown>,
  sessionId?: string,
) {
  const seen: {
    model?: Parameters<StreamFn>[0];
    headers?: NonNullable<Parameters<StreamFn>[2]>["headers"];
    payload: Record<string, unknown>;
  } = { payload: structuredClone(payload) };
  const underlying: StreamFn = (model, _context, options) => {
    seen.model = model;
    seen.headers = options?.headers;
    options?.onPayload?.(seen.payload, model);
    return {} as ReturnType<StreamFn>;
  };
  void wrapOpencodeStream(underlying, thinkingLevel)(
    { provider: PROVIDER, id: row.id, api: row.row.api, compat: {} } as Model<"openai-completions">,
    { messages: [] } as Context,
    sessionId ? { sessionId } : {},
  );
  return seen;
}

describe("OpenCode Go's models come from the curated catalogue", () => {
  it("connects through a curated KNOWN_PROVIDERS entry with a connect card", () => {
    const known = getKnownProvider(PROVIDER);

    expect(known).toMatchObject({
      id: PROVIDER,
      curated: true,
      baseUrl: `${BASE}/v1`,
      baseUrlByApi: { "anthropic-messages": BASE },
      envVars: ["OPENCODE_API_KEY", "OPENCODE_ZEN_API_KEY"],
    });
    expect(known?.card?.auth).toBe("api_key");
  });

  it("registers every row at its wire API's URL: Messages at the root, the rest under /v1", () => {
    const known = getKnownProvider(PROVIDER)!;
    // The entry names its wire API: only one the catalogue decides leaves it out.
    const api = known.api ?? expect.unreachable(`${PROVIDER}'s KNOWN_PROVIDERS entry names no api`);
    const registry = capturingRegistry();

    registerCuratedProviders(registry as never, {
      gatedProviders: [{ id: known.id, baseUrl: known.baseUrl, api, baseUrlByApi: known.baseUrlByApi }],
    });

    const registered = registry.calls.find((entry) => entry.id === PROVIDER)?.config;
    expect(registered?.models?.map((model) => model.id)).toEqual(rows().map((model) => model.id));
    for (const { id, row } of rows()) {
      const model = registered?.models?.find((candidate) => candidate.id === id);
      expect(model?.baseUrl ?? registered?.baseUrl, id).toBe(row.api === "anthropic-messages" ? BASE : `${BASE}/v1`);
    }
  });

  it("seeds the recommended row as the default and its allowlist entry, with no provider block", () => {
    const recommended = realCatalogue.recommended(PROVIDER);

    expect(opencodeGoDefaultModelRef()).toBe(recommended.ref);
    const cfg = applyOpencodeGoConfig({});
    expect(primaryOf(cfg)).toBe(recommended.ref);
    expect(cfg.agents?.defaults?.models).toHaveProperty([recommended.ref]);
    expect(cfg.models?.providers?.[PROVIDER]).toBeUndefined();
    expect(primaryOf(applyOpencodeGoProviderConfig({}))).toBeUndefined();
  });

  it("reads the catalogue in hand when called, so a catalogue with no Go file seeds nothing", () => {
    const restore = installFixtureCatalogue();
    try {
      expect(opencodeGoDefaultModelRef()).toBeUndefined();
      expect(applyOpencodeGoConfig({})).toEqual({});
    } finally {
      restore();
    }
  });
});

describe("OpenCode Go's wire rules", () => {
  it("sends the conversation's session id in the OpenCode session header", () => {
    const [first] = rows();
    expect(send(first, undefined, {}, "session-1").headers).toEqual({ [OPENCODE_SESSION_HEADER]: "session-1" });
    expect(send(first, undefined, {}).headers).toBeUndefined();
  });

  it("sends max_tokens, not max_completion_tokens, on Chat Completions", () => {
    const completions = rows().find(({ row }) => row.api === "openai-completions")!;
    const compat = send(completions, undefined, {}).model?.compat as { maxTokensField?: string } | undefined;
    expect(compat?.maxTokensField).toBe("max_tokens");
  });

  it("writes each Chat Completions row's own effort level, and none for a row that takes no control", () => {
    for (const row of rows().filter(({ row: r }) => r.api === "openai-completions")) {
      const spec = curatedEffortSpec(PROVIDER, row.id)!;
      const sent = send(row, spec.default, { reasoning_effort: "medium" }).payload;
      if (spec.default === "adaptive") {
        expect(sent.reasoning_effort, row.id).toBeUndefined();
      } else {
        expect(sent.reasoning_effort, row.id).toBe(spec.default);
      }
    }
  });
});

describe("OpenCode Go is a plan", () => {
  it("prices every row at zero and carries the plan's terms and billing notes", () => {
    for (const { id, row } of rows()) {
      expect(row.cost, id).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    }
    const account = curatedProviderAccount(PROVIDER);
    expect(account?.billingNote).toBeTruthy();
    expect(account?.termsNote).toBeTruthy();
  });
});
