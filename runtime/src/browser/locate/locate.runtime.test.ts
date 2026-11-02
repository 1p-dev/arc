/**
 * The locator's side call: the model choice under the browser-locate scope, a
 * sandboxed agent kept off judgement vendors, each route's answer used, and a
 * log line with counts but never the agent's words or the page's.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const doubles = vi.hoisted(() => ({
  jobs: [] as unknown[],
  choice: null as null | Record<string, unknown>,
  judge: vi.fn(),
  chat: vi.fn(),
  logged: [] as Array<Record<string, unknown>>,
}));

vi.mock("../../agents/routing/helper-model.runtime.js", () => ({
  createHelperModelChooser: (_ctx: unknown, job: unknown) => {
    doubles.jobs.push(job);
    return { choose: () => doubles.choice, noModelReason: () => undefined };
  },
}));
vi.mock("../../judge/service.js", () => ({ judge: doubles.judge }));
vi.mock("../../agents/routing/helper-chat.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/routing/helper-chat.runtime.js")>()),
  runHelperChatChain: doubles.chat,
}));
vi.mock("../../logging/tagged-log.js", () => ({
  getTaggedLogger: () => ({ info: (fields: Record<string, unknown>) => doubles.logged.push(fields) }),
}));

import { BROWSER_LOCATE_ROUTING_SCOPE } from "../../agents/routing/needs.js";
import { locateSteps } from "./locate.runtime.js";

const SNAPSHOT = [
  "- main [ref=e1]:",
  '  - button "Continue to payment" [ref=e23]',
  '  - button "Save for later" [ref=e24]',
  "  - paragraph [ref=e30]: SECRET-PAGE-WORDS",
].join("\n");
const PARAMS = {
  steps: [{ kind: "click" as const, find: "go on to paying" }],
  snapshot: SNAPSHOT,
  page: { url: "https://shop.example/" },
};
const CTX = { agentId: "main", sessionKey: "agent:main:aa:one" };

beforeEach(() => {
  doubles.jobs.length = 0;
  doubles.logged.length = 0;
  doubles.choice = null;
  doubles.judge.mockReset();
  doubles.chat.mockReset();
});

describe("locateSteps", () => {
  it("chooses its model under the browser-locate scope, and keeps a sandboxed agent off judgement models", async () => {
    await locateSteps({ ...CTX, jailed: true }, PARAMS);
    expect(doubles.jobs).toEqual([{ scope: BROWSER_LOCATE_ROUTING_SCOPE, label: "browser locate", judgement: false }]);
    await locateSteps(CTX, PARAMS);
    expect(doubles.jobs[1]).toMatchObject({ judgement: true });
  });

  it("acts on the judgement model's choice, asked as provider/model", async () => {
    doubles.choice = { kind: "judgement", provider: "typesafe", model: "jev-1.13.0", step: "judgement" };
    doubles.judge.mockResolvedValue({
      provider: "typesafe",
      model: "jev-1.13.0",
      answers: {
        step0: { type: "choice", choice: "e23", probabilities: { e23: 0.9, e24: 0.05, none: 0.05 }, confidence: 0.8 },
      },
      latencyMs: 180,
    });
    const outcome = await locateSteps(CTX, PARAMS);
    expect(doubles.judge.mock.calls[0]?.[0]).toMatchObject({ model: "typesafe/jev-1.13.0" });
    expect(outcome).toMatchObject({ route: "judgement", model: "typesafe/jev-1.13.0", calls: 1 });
    expect(outcome.decisions[0]).toMatchObject({ kind: "act", candidate: { ref: "e23" } });
  });

  it("acts on the chat model's answer when no judgement model is connected", async () => {
    doubles.choice = { kind: "chat", provider: "anthropic", model: "claude-haiku-5-5", step: "fast" };
    doubles.chat.mockResolvedValue({
      ok: true,
      value: [{ ref: "e23", p: 0.95, ranked: [] }],
      provider: "anthropic",
      model: "claude-haiku-5-5",
      latencyMs: 2000,
    });
    const outcome = await locateSteps(CTX, PARAMS);
    expect(outcome).toMatchObject({ route: "chat", model: "anthropic/claude-haiku-5-5" });
    expect(outcome.decisions[0]).toMatchObject({ kind: "act", candidate: { ref: "e23" } });
  });

  it("says why when the model fails, and offers the closest elements instead of acting", async () => {
    doubles.choice = { kind: "judgement", provider: "typesafe", model: "jev-1.13.0", step: "judgement" };
    doubles.judge.mockRejectedValue(new Error("typesafe answered 401"));
    const outcome = await locateSteps(CTX, { ...PARAMS, steps: [{ kind: "click", find: "save it for later" }] });
    expect(outcome.reason).toBe("typesafe answered 401");
    const decision = outcome.decisions[0];
    expect(decision?.kind).toBe("unsure");
    expect(decision?.kind !== "act" && decision?.options[0]?.candidate.ref).toBe("e24");
  });

  it("asks no model for a step whose label matches exactly", async () => {
    doubles.choice = { kind: "judgement", provider: "typesafe", model: "jev-1.13.0", step: "judgement" };
    const outcome = await locateSteps(CTX, { ...PARAMS, steps: [{ kind: "click", find: "Save for later" }] });
    expect(doubles.judge).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ route: "exact", decisions: [{ kind: "act", via: "exact" }] });
  });

  it("logs counts and timings, never the agent's words or the page's", async () => {
    doubles.choice = { kind: "chat", provider: "anthropic", model: "claude-haiku-5-5", step: "fast" };
    doubles.chat.mockResolvedValue({
      ok: true,
      value: [{ ref: "e23", p: 0.95, ranked: [] }],
      provider: "anthropic",
      model: "claude-haiku-5-5",
      latencyMs: 2000,
    });
    await locateSteps(CTX, PARAMS);
    expect(doubles.logged).toHaveLength(1);
    expect(doubles.logged[0]).toMatchObject({ evt: "browser-locate", steps: 1, route: "chat", acted: 1 });
    const line = JSON.stringify(doubles.logged[0]);
    expect(line).not.toContain("go on to paying");
    expect(line).not.toContain("SECRET-PAGE-WORDS");
    expect(line).not.toContain("Continue to payment");
  });
});
