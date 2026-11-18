import { describe, expect, it } from "vitest";
import { realCatalogue, type ModelHandle } from "../../test/helpers/models.js";
import type { ThinkLevel } from "../auto-reply/thinking.js";
import { curatedRequestContract } from "../catalog/curated-models.js";
import { requestViolations } from "../catalog/request-contract-check.js";
import { holdSwappedAnthropicBody } from "../gateway/protocol-proxy-anthropic-swap.js";
import { upstreamResponsesBody } from "../gateway/protocol-proxy-responses-wire.js";
import type { ProviderResponsesForward } from "../plugins/types.js";
import {
  captureRequests,
  chatTurn,
  compaction,
  modelOf,
  providerTest,
  proxied,
  simpleCompletion,
  takeBody,
} from "./request-contract.test-support.js";

// The catalogue's request contract over every row the catalogue ships and every
// path that sends to one: what each path really sends, read from the body fetch
// receives, carries nothing the row says its model refuses (requestViolations):
// no effort off the row's ladder or to a row that takes none, no parameter it
// refuses, no output cap past its own, no forced tool choice where it refuses
// one, and to an adaptive Claude row only adaptive thinking or its own off
// setting. So a row whose facts would make a path send its model something it
// refuses fails here, and so does a path that skips the transport seam or the
// row's shaper. Each path asks for the worst its callers do: no level at all
// (the provider Test, titles), the compactor's least level, each chat level,
// a temperature (the topic label and the spoken-reply summary sent 0.3), an
// output cap past any model's (helper chats double theirs) and a forced tool
// choice. On the Anthropic wire, the strict endpoint's body built for another
// model and served as this row (a harness's swap) is swept too.
//
// Left out, each for a reason of its own: the Codex wire, whose client needs a
// signed-in account's token before it builds a request; Amazon Bedrock, which
// goes through the AWS SDK and whose rows are swept at every level in
// bedrock-request-shape's own tests; and Anthropic on Vertex, whose client
// reaches for Google credentials first.

captureRequests();

const SWEPT_APIS: ReadonlySet<string> = new Set([
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
  "ollama",
]);
/** The APIs a chat turn runs on through the API registry and the protocol proxy serves (Ollama's chat turn is its own stream). */
const REGISTRY_APIS: ReadonlySet<string> = new Set([
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
]);
const UNSWEPT_PROVIDERS: ReadonlySet<string> = new Set(["anthropic-vertex"]);

/** Far past any model's output cap. */
const UNBOUNDED = 10_000_000;

/** A forced tool choice as each api's stream options spell it. */
function forcedToolChoice(api: string): string {
  return api === "anthropic-messages" || api === "google-generative-ai" ? "any" : "required";
}

const rows = realCatalogue
  .all()
  .filter((handle) => SWEPT_APIS.has(handle.row.api ?? "") && !UNSWEPT_PROVIDERS.has(handle.provider));

/** What the request one path sent carries that the row refuses, each named for the path. */
async function violationsOf(handle: ModelHandle, path: string, send: () => Promise<void>): Promise<string[]> {
  await send();
  const body = takeBody();
  if (!body) {
    return [`${path}: no request reached fetch`];
  }
  const contract = curatedRequestContract(handle.provider, handle.id, handle.row.api ?? "");
  if (!contract) {
    return [`${path}: the row has no request contract`];
  }
  return requestViolations(contract, body).map((violation) => `${path}: ${violation}`);
}

/** The Responses forward route's body, at its worst. */
function forwardedBody(handle: ModelHandle): Record<string, unknown> {
  const sent = upstreamResponsesBody(
    {
      model: handle.ref,
      input: "hello",
      stream: false,
      temperature: 0.3,
      top_p: 0.9,
      parallel_tool_calls: true,
      text: { verbosity: "low" },
      max_output_tokens: UNBOUNDED,
      tools: [{ type: "function", name: "lookup", parameters: { type: "object", properties: {} } }],
      tool_choice: "required",
      reasoning: { effort: "none", summary: "auto" },
    },
    modelOf(handle),
    undefined,
    {} as ProviderResponsesForward,
  );
  return JSON.parse(sent.json) as Record<string, unknown>;
}

/**
 * The bodies a harness builds for another model, at their worst, as the strict Anthropic endpoint serves them as this
 * row when the harness named a model it does not serve (protocol-proxy-anthropic-swap.ts): a budget, each effort with
 * each thinking setting and with none, each off setting with no effort, and every refusable field set.
 */
function swappedBodies(handle: ModelHandle): Array<Record<string, unknown>> {
  const base = {
    model: handle.id,
    max_tokens: UNBOUNDED,
    temperature: 0.3,
    top_p: 0.9,
    top_k: 5,
    tools: [{ name: "lookup", input_schema: { type: "object", properties: {} } }],
    tool_choice: { type: "any" },
    messages: [{ role: "user", content: "hello" }],
  };
  const settings = [{ type: "adaptive" }, { type: "disabled" }, { type: "between_tools" }, undefined];
  return [
    { ...base, thinking: { type: "enabled", budget_tokens: 31_999 } },
    { ...base, thinking: { type: "disabled" } },
    { ...base, thinking: { type: "between_tools" } },
    ...["minimal", "low", "medium", "high", "xhigh", "max"].flatMap((effort) =>
      settings.map((thinking) => ({ ...base, output_config: { effort }, ...(thinking ? { thinking } : {}) })),
    ),
  ];
}

describe("every shipped row's requests carry nothing its row says the model refuses", () => {
  it("has rows to sweep on every swept api", () => {
    for (const api of SWEPT_APIS) {
      expect(
        rows.some((handle) => handle.row.api === api),
        api,
      ).toBe(true);
    }
  });

  it.each(rows.map((handle) => [handle.ref, handle] as const))("%s, on every path", async (_ref, handle) => {
    const api = handle.row.api ?? "";
    const found = [
      ...(await violationsOf(handle, "the provider Test", () => providerTest(handle))),
      ...(await violationsOf(handle, "a simple completion with no level", () =>
        simpleCompletion(handle, { maxTokens: UNBOUNDED, temperature: 0.3 }),
      )),
      ...(await violationsOf(handle, "a simple completion forcing a tool", () =>
        simpleCompletion(handle, { maxTokens: 512, toolChoice: forcedToolChoice(api) } as never, true),
      )),
      ...(await violationsOf(handle, "a compaction", () => compaction(handle))),
    ];
    if (REGISTRY_APIS.has(api)) {
      const levels = new Set<ThinkLevel>(["off", ...((handle.row.effort?.levels ?? []) as ThinkLevel[])]);
      for (const level of levels) {
        found.push(...(await violationsOf(handle, `a chat turn at ${level}`, () => chatTurn(handle, level))));
      }
      found.push(
        ...(await violationsOf(handle, "a proxied request", () =>
          proxied(handle, {
            temperature: 0.3,
            maxTokens: UNBOUNDED,
            // A caller's effort on Google as the proxy passes it on (applyReasoningEffort).
            ...(api === "google-generative-ai" ? { thinking: { enabled: true, level: "low" } } : {}),
          }),
        )),
      );
    }
    if (api === "anthropic-messages") {
      const contract = curatedRequestContract(handle.provider, handle.id, api);
      for (const body of swappedBodies(handle)) {
        const held = holdSwappedAnthropicBody({ provider: handle.provider, id: handle.id, api }, body);
        const asked = JSON.stringify({ thinking: body.thinking, output_config: body.output_config });
        found.push(
          ...(contract ? requestViolations(contract, held) : ["no request contract"]).map(
            (violation) => `the strict endpoint, served in place of another model (${asked}): ${violation}`,
          ),
        );
      }
    }
    if (api === "openai-responses") {
      const contract = curatedRequestContract(handle.provider, handle.id, api);
      found.push(
        ...(contract ? requestViolations(contract, forwardedBody(handle)) : ["no request contract"]).map(
          (violation) => `the Responses forward route: ${violation}`,
        ),
      );
    }
    expect(found).toEqual([]);
  });
});
