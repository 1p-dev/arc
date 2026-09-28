import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Context, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { realCatalogue, type ModelHandle } from "../../../test/helpers/models.js";
import { curatedEffortSpec, type EffortLevel, toModelDefinition } from "../../catalog/curated-models.js";
import { __testing as vertexTesting } from "../anthropic-vertex-stream.js";
import { streamSimple } from "../pi-api-registry.js";
import { prepareModelForSimpleCompletion } from "../simple-completion-transport.js";
import {
  bindsThinkingToPrefixStopgap,
  createAnthropicEffortWrapper,
  THINKING_BINDING_STOPGAP_MODEL_IDS,
} from "./anthropic-stream-wrappers.js";

// STOPGAP (#888): the models that bind thinking blocks to the conversation
// prefix send `thinking.block_binding.prefix_mismatch_behavior: "drop_block"`
// with its beta on adaptive thinking, so an account created on or after
// 2026-08-31 drops a block whose prefix changed rather than refuse the request;
// and a simple completion with no level (the provider-health probe) leaves
// `thinking` out on a row that cannot switch thinking off, rather than send the
// `disabled` it refuses. The row field `thinkingBinding` replaces the id list.

const BINDING_BETA = "thinking-binding-controls-2026-08-01";
const INTERLEAVED_BETA = "interleaved-thinking-2025-05-14";
// pragma: allowlist nextline secret
const API_KEY = "sk-ant-api03-test-key"; // secret-scan-ok -- a fake test key
// pragma: allowlist nextline secret
const OAUTH_TOKEN = "sk-ant-oat01-test-token"; // secret-scan-ok -- a fake test token

type Sent = { payload: Record<string, unknown>; headers: Record<string, string | null> | undefined };

/** Runs the effort wrapper the way pi-ai does, and returns the payload and headers it hands on. */
function send(handle: ModelHandle, thinkingLevel?: string, apiKey = API_KEY, headers?: Record<string, string>): Sent {
  const payload: Record<string, unknown> = { thinking: { type: "enabled", budget_tokens: 16384 }, temperature: 0.7 };
  let sent: Record<string, string | null> | undefined;
  const underlying: StreamFn = (model, _context, options) => {
    sent = options?.headers;
    options?.onPayload?.(payload, model);
    return {} as ReturnType<StreamFn>;
  };
  const wrapped = createAnthropicEffortWrapper(underlying, thinkingLevel);
  void wrapped(
    { api: "anthropic-messages", provider: handle.provider, id: handle.id } as Model<"anthropic-messages">,
    { messages: [] } as Context,
    { apiKey, ...(headers ? { headers } : {}) },
  );
  return { payload, headers: sent };
}

function betas(headers: Record<string, string | null> | undefined): string[] {
  const value = Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === "anthropic-beta")?.[1];
  return value ? value.split(",") : [];
}

/** The stopgap's models as the catalogue carries them, on the providers it covers. */
function bindingRows(): ModelHandle[] {
  return realCatalogue
    .all()
    .filter((handle) => THINKING_BINDING_STOPGAP_MODEL_IDS.has(handle.id))
    .filter((handle) => bindsThinkingToPrefixStopgap(handle.provider, handle.id));
}

const LEVELS: Array<EffortLevel | undefined> = [
  undefined,
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "adaptive",
];

describe("the thinking-binding stopgap (#888)", () => {
  it("covers the binding models on Anthropic and on Vertex, where the catalogue carries them", () => {
    const rows = bindingRows();
    expect(new Set(rows.map((handle) => handle.provider))).toEqual(new Set(["anthropic", "anthropic-vertex"]));
    // Every row it covers is always-on adaptive: nothing it binds can be sent `disabled` or `between_tools`.
    for (const handle of rows) {
      expect(handle.row.compat?.anthropicAdaptiveThinking, handle.ref).toBe(true);
      expect(curatedEffortSpec(handle.provider, handle.id)?.levels, handle.ref).not.toContain("off");
    }
  });

  it("asks for a changed prefix's blocks to be dropped at every effort, with the beta and every other beta kept", () => {
    for (const handle of bindingRows()) {
      for (const level of LEVELS) {
        const { payload, headers } = send(handle, level);
        const at = `${handle.ref} at ${level ?? "the default"}`;
        expect(payload.thinking, at).toEqual({
          type: "adaptive",
          display: "summarized",
          block_binding: { prefix_mismatch_behavior: "drop_block" },
        });
        expect(payload.temperature, at).toBeUndefined();
        // The API-key client's own list, restated because the header replaces it, then the binding beta.
        const expected = handle.provider === "anthropic" ? [INTERLEAVED_BETA, BINDING_BETA] : [BINDING_BETA];
        expect(betas(headers), at).toEqual(expected);
      }
    }
  });

  it("keeps the sign-in betas on the sign-in route", () => {
    const handle = realCatalogue.where(
      "a binding row on Anthropic",
      (row) => row.provider === "anthropic" && bindsThinkingToPrefixStopgap(row.provider, row.id),
    );
    const { headers } = send(handle, "high", OAUTH_TOKEN);
    expect(betas(headers)).toEqual(["claude-code-20250219", "oauth-2025-04-20", INTERLEAVED_BETA, BINDING_BETA]);
  });

  it("adds to a beta list a wrapper already set, rather than replace it", () => {
    const handle = bindingRows()[0];
    const { headers } = send(handle, "high", API_KEY, { "anthropic-beta": "some-beta-2026-01-01" });
    expect(betas(headers)).toEqual(["some-beta-2026-01-01", BINDING_BETA]);
  });

  it("covers a dated snapshot, and no other provider serving the same id", () => {
    const [id] = THINKING_BINDING_STOPGAP_MODEL_IDS;
    expect(bindsThinkingToPrefixStopgap("anthropic", `${id}-20261001`)).toBe(true);
    expect(bindsThinkingToPrefixStopgap("anthropic", `${id}-mini`)).toBe(false);
    expect(bindsThinkingToPrefixStopgap("opencode", id)).toBe(false);
    expect(bindsThinkingToPrefixStopgap(undefined, id)).toBe(false);
  });

  it("leaves a model that does not bind exactly as before", () => {
    const off = realCatalogue.where(
      "an adaptive Claude row on Anthropic that can switch thinking off, outside the stopgap",
      (row) =>
        row.provider === "anthropic" &&
        row.compat?.anthropicAdaptiveThinking === true &&
        !bindsThinkingToPrefixStopgap(row.provider, row.id) &&
        (curatedEffortSpec(row.provider, row.id)?.levels.includes("off") ?? false),
    );
    expect(send(off, "high")).toEqual({
      payload: { thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: "high" } },
      headers: undefined,
    });
    expect(send(off, "off")).toEqual({ payload: { thinking: { type: "disabled" } }, headers: undefined });
  });
});

describe("the Vertex client carries a wrapper's beta (#888)", () => {
  it("forwards the anthropic-beta option header on each request, and nothing when there is none", () => {
    const calls: Array<{ params: unknown; options: unknown }> = [];
    const fake = {
      messages: {
        create(params: unknown, options?: unknown) {
          calls.push({ params, options });
          return "sent";
        },
      },
    };
    const plain = vertexTesting.clientWithRequestBetas(fake as never, undefined);
    expect(plain).toBe(fake);
    const withBeta = vertexTesting.clientWithRequestBetas(fake as never, {
      "anthropic-beta": BINDING_BETA,
    }) as unknown as typeof fake;
    expect(withBeta.messages.create({ model: "m" }, { headers: { "x-other": "1" } })).toBe("sent");
    expect(calls).toEqual([
      { params: { model: "m" }, options: { headers: { "x-other": "1", "anthropic-beta": BINDING_BETA } } },
    ]);
  });
});

/** The body pi-ai builds for a completion with no level (the provider-health probe's), after the completion's preparation. */
async function probeBody(handle: ModelHandle): Promise<Record<string, unknown>> {
  const definition = toModelDefinition(handle.row);
  const model = {
    ...definition,
    provider: handle.provider,
    baseUrl: "https://api.anthropic.com",
  } as unknown as Model<Api>;
  let body: Record<string, unknown> | undefined;
  const stream = streamSimple(
    prepareModelForSimpleCompletion({ model }),
    { messages: [{ role: "user", content: "ping", timestamp: 0 }] },
    {
      apiKey: API_KEY,
      maxTokens: 16,
      onPayload: (payload) => {
        body = payload as Record<string, unknown>;
        // Stop before anything is sent.
        throw new Error("captured");
      },
    },
  );
  for await (const event of stream) {
    if (event.type === "error" || event.type === "done") {
      break;
    }
  }
  if (!body) {
    throw new Error(`no body for ${handle.ref}`);
  }
  return body;
}

describe("a completion with no level on a row that cannot switch thinking off", () => {
  it("leaves thinking out, never `disabled`, on every such Anthropic row", async () => {
    const rows = realCatalogue
      .all()
      .filter(
        (handle) =>
          handle.provider === "anthropic" &&
          handle.row.compat?.anthropicAdaptiveThinking === true &&
          !(curatedEffortSpec(handle.provider, handle.id)?.levels.includes("off") ?? true),
      );
    expect(rows.length).toBeGreaterThan(0);
    for (const handle of rows) {
      const body = await probeBody(handle);
      expect("thinking" in body, handle.ref).toBe(false);
    }
  });

  it("still sends `disabled` where the row can switch thinking off", async () => {
    const off = realCatalogue.where(
      "an adaptive Claude row on Anthropic that can switch thinking off",
      (row) =>
        row.provider === "anthropic" &&
        row.compat?.anthropicAdaptiveThinking === true &&
        (curatedEffortSpec(row.provider, row.id)?.levels.includes("off") ?? false),
    );
    expect((await probeBody(off)).thinking).toEqual({ type: "disabled" });
  });
});
