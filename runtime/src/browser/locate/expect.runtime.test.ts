/**
 * The check's side call: the model choice under the browser-locate scope, a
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
import { checkExpectation } from "./expect.runtime.js";

const SNAPSHOT = ['- button "Cart, 2 items" [ref=e13]', "- paragraph [ref=e30]: SECRET-PAGE-WORDS"].join("\n");
const PARAMS = { expect: "the cart shows two things", snapshot: SNAPSHOT, page: { url: "https://shop.example/cart" } };
const CTX = { agentId: "main", sessionKey: "agent:main:aa:one" };
const JEV = { kind: "judgement", provider: "typesafe", model: "jev-1.13.0", step: "judgement" };

beforeEach(() => {
  doubles.jobs.length = 0;
  doubles.logged.length = 0;
  doubles.choice = null;
  doubles.judge.mockReset();
  doubles.chat.mockReset();
});

describe("checkExpectation", () => {
  it("chooses its model under the browser-locate scope, and keeps a sandboxed agent off judgement models", async () => {
    await checkExpectation({ ...CTX, jailed: true }, PARAMS);
    expect(doubles.jobs).toEqual([{ scope: BROWSER_LOCATE_ROUTING_SCOPE, label: "browser check", judgement: false }]);
    await checkExpectation(CTX, PARAMS);
    expect(doubles.jobs[1]).toMatchObject({ judgement: true });
  });

  it("asks the judgement model about the page text, without refs", async () => {
    doubles.choice = JEV;
    doubles.judge.mockResolvedValue({
      provider: "typesafe",
      model: "jev-1.13.0",
      answers: { expect: { type: "noul", noul: 0.93 }, injected: { type: "noul", noul: 0.02 } },
      latencyMs: 180,
    });
    const outcome = await checkExpectation(CTX, PARAMS);
    const asked = doubles.judge.mock.calls[0]?.[0] as { model: string; state: { content: string } };
    expect(asked.model).toBe("typesafe/jev-1.13.0");
    expect(asked.state.content).toContain('button "Cart, 2 items"');
    expect(asked.state.content).not.toContain("[ref=");
    expect(outcome).toMatchObject({
      verdict: "yes",
      p: 0.93,
      route: "judgement",
      model: "typesafe/jev-1.13.0",
      calls: 1,
    });
  });

  it("says why when the judgement model fails", async () => {
    doubles.choice = JEV;
    doubles.judge.mockRejectedValue(new Error("typesafe answered 401"));
    expect(await checkExpectation(CTX, PARAMS)).toMatchObject({
      verdict: "unchecked",
      reason: "typesafe answered 401",
    });
  });

  it("uses the chat model's answer when no judgement model is connected", async () => {
    doubles.choice = { kind: "chat", provider: "anthropic", model: "claude-haiku-5-5", step: "fast" };
    doubles.chat.mockResolvedValue({
      ok: true,
      value: { yes: 0.9 },
      provider: "anthropic",
      model: "claude-haiku-5-5",
      latencyMs: 2000,
    });
    expect(await checkExpectation(CTX, PARAMS)).toMatchObject({
      verdict: "yes",
      route: "chat",
      model: "anthropic/claude-haiku-5-5",
    });
  });

  it("does not check without a model, and says so", async () => {
    expect(await checkExpectation(null, PARAMS)).toMatchObject({ verdict: "unchecked", route: "none" });
    expect(await checkExpectation(CTX, PARAMS)).toMatchObject({ verdict: "unchecked", route: "none" });
  });

  it("logs counts and timings, never the agent's words or the page's", async () => {
    doubles.choice = JEV;
    doubles.judge.mockResolvedValue({
      provider: "typesafe",
      model: "jev-1.13.0",
      answers: { expect: { type: "noul", noul: 0.1 }, injected: { type: "noul", noul: 0.02 } },
      latencyMs: 180,
    });
    await checkExpectation(CTX, PARAMS);
    expect(doubles.logged).toHaveLength(1);
    expect(doubles.logged[0]).toMatchObject({ evt: "browser-expect", route: "judgement", verdict: "no", parts: 1 });
    const line = JSON.stringify(doubles.logged[0]);
    expect(line).not.toContain("two things");
    expect(line).not.toContain("SECRET-PAGE-WORDS");
    expect(line).not.toContain("Cart, 2 items");
  });
});
