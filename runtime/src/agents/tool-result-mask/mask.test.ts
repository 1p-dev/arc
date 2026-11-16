/**
 * The tool-result mask takes out EXACT stored values and nothing else
 * (operator ruling, 2026-11-14: "i want to avoid false positives.. sometimes
 * tools simply need information that you might confuse for a secret"), and
 * every masked result says how to get the full text back.
 */

import { createHash, randomUUID } from "node:crypto";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import { createSensitiveToolResultDetails } from "../sensitive-tool-result.js";
import { maskToolResult, turnCanUnmask, UNMASK_TOOL_NAME, unmaskHint } from "./mask.js";

const stored = (label: string) => `sample-${label}-${"q7Lm".repeat(4)}`;
const SECRETS = [
  { name: "OpenAI key", value: stored("openai") },
  { name: "Stripe key", value: stored("stripe") },
];

function textResult(text: string): AgentToolResult<unknown> {
  return { content: [{ type: "text", text }], details: { status: "ok" } };
}

function texts(result: AgentToolResult<unknown>): string[] {
  return result.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
}

describe("maskToolResult", () => {
  it("masks an exact stored value wherever it appears and names the secret, never its value", () => {
    const result = textResult(`OPENAI=${stored("openai")}\nagain: ${stored("openai")} and ${stored("stripe")}`);
    const outcome = maskToolResult(result, SECRETS, "call-1");
    const [masked, hint] = texts(outcome.result);
    expect(masked).toBe("OPENAI=[masked]\nagain: [masked] and [masked]");
    expect(outcome.maskedNames.toSorted()).toEqual(["OpenAI key", "Stripe key"]);
    expect(hint).toBe(unmaskHint(outcome.maskedNames, "call-1"));
    expect(JSON.stringify(outcome.result)).not.toContain(stored("openai"));
  });

  it("tells the agent the one call that gets the full text back", () => {
    const hint = unmaskHint(["OpenAI key"], "call_0");
    expect(hint).toContain("[masked] stands for a stored secret (OpenAI key)");
    expect(hint).toContain(`tools_load({"tools":["${UNMASK_TOOL_NAME}"],"call":{"toolCallId":"call_0"`);
  });

  it("passes look-alikes through untouched: a random token, a sha, a UUID, a base64 blob, an unstored key", () => {
    const lookalikes = [
      randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""),
      createHash("sha256").update("commit").digest("hex"),
      createHash("sha1").update("commit").digest("hex"),
      randomUUID(),
      Buffer.from(stored("openai").toUpperCase()).toString("base64"),
      ["sk", "proj", "Zx9".repeat(12)].join("-"),
      stored("openai").slice(0, -1),
    ];
    const result = textResult(lookalikes.join("\n"));
    const outcome = maskToolResult(result, SECRETS, "call-2");
    expect(outcome.maskedNames).toEqual([]);
    expect(outcome.result).toBe(result);
  });

  it("masks the longer of two stored values whole when one contains the other", () => {
    const inner = { name: "inner", value: stored("inner") };
    const outer = { name: "outer", value: `${stored("inner")}-and-more` };
    const outcome = maskToolResult(textResult(`v=${outer.value}`), [outer, inner], "call-3");
    expect(texts(outcome.result)[0]).toBe("v=[masked]");
    expect(outcome.maskedNames).toEqual(["outer"]);
  });

  it("leaves a result the tool handed over on purpose alone (an oc_vault read, or an unmask)", () => {
    const result: AgentToolResult<unknown> = {
      content: [{ type: "text", text: stored("openai") }],
      details: createSensitiveToolResultDetails({ sensitive: true }),
    };
    const outcome = maskToolResult(result, SECRETS, "call-4");
    expect(outcome.result).toBe(result);
    expect(outcome.maskedNames).toEqual([]);
  });

  it("masks the details the transcript and the tool card keep, without a hint when the model saw none", () => {
    const result: AgentToolResult<unknown> = {
      content: [{ type: "text", text: "done" }],
      details: { status: "completed", aggregated: `KEY=${stored("openai")}`, tail: [stored("stripe")] },
    };
    const outcome = maskToolResult(result, SECRETS, "call-7");
    expect(JSON.stringify(outcome.result)).not.toContain(stored("openai"));
    expect(JSON.stringify(outcome.result)).not.toContain(stored("stripe"));
    expect(outcome.result.details).toEqual({ status: "completed", aggregated: "KEY=[masked]", tail: ["[masked]"] });
    expect(outcome.hinted).toBe(false);
    expect(texts(outcome.result)).toEqual(["done"]);
    expect(outcome.maskedNames.toSorted()).toEqual(["OpenAI key", "Stripe key"]);
  });

  it("leaves images and a result with nothing stored in it exactly as they were", () => {
    const image = { type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" };
    const result: AgentToolResult<unknown> = { content: [image, { type: "text", text: "nothing here" }], details: {} };
    expect(maskToolResult(result, SECRETS, "call-5").result).toBe(result);
    expect(maskToolResult(textResult(stored("openai")), [], "call-6").maskedNames).toEqual([]);
  });
});

describe("turnCanUnmask", () => {
  const allowed = (...names: string[]) => new Set(names);
  it("masks a turn that can load the unmask tool, or already has it", () => {
    expect(turnCanUnmask({ allowed: allowed("tools_load"), loadable: allowed(UNMASK_TOOL_NAME) })).toBe(true);
    expect(turnCanUnmask({ allowed: allowed("tools_load", UNMASK_TOOL_NAME), loadable: allowed() })).toBe(true);
  });

  it("never masks a turn that cannot undo it", () => {
    expect(turnCanUnmask({ allowed: allowed(), loadable: allowed(UNMASK_TOOL_NAME) })).toBe(false);
    expect(turnCanUnmask({ allowed: allowed("tools_load"), loadable: allowed() })).toBe(false);
    expect(
      turnCanUnmask({ allowed: allowed("tools_load"), loadable: allowed(UNMASK_TOOL_NAME), deny: [UNMASK_TOOL_NAME] }),
    ).toBe(false);
    expect(
      turnCanUnmask({ allowed: allowed("tools_load"), loadable: allowed(UNMASK_TOOL_NAME), deny: ["tools_load"] }),
    ).toBe(false);
  });
});
