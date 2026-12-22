/**
 * The locator's side call: the model choice under the browser-locate scope, a
 * sandboxed agent kept off judgement vendors, each route's answer used, and a
 * log line with counts but never the agent's words or the page's.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const doubles = vi.hoisted(() => ({
  jobs: [] as unknown[],
  choice: null as null | Record<string, unknown>,
  /** What the chooser says when asked for a chat model (judgement: false) while a judgement model is the choice. */
  chatChoice: undefined as undefined | null | Record<string, unknown>,
  judge: vi.fn(),
  chat: vi.fn(),
  logged: [] as Array<Record<string, unknown>>,
}));

vi.mock("../../agents/routing/helper-model.runtime.js", () => ({
  createHelperModelChooser: (_ctx: unknown, job: unknown) => {
    doubles.jobs.push(job);
    const asksForChat = (job as { judgement?: boolean }).judgement === false && doubles.chatChoice !== undefined;
    return { choose: () => (asksForChat ? doubles.chatChoice : doubles.choice), noModelReason: () => undefined };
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
import { locateAmong, locateSteps } from "./locate.runtime.js";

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
  doubles.chatChoice = undefined;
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

  describe("when the decision model times out or fails", () => {
    const timeout = new Error("could not reach TypeSafe: The operation was aborted due to timeout.");
    const judgementChoice = { kind: "judgement", provider: "typesafe", model: "jev-1.13.0", step: "judgement" };

    it("falls back to the chat route, which acts, and says so", async () => {
      doubles.choice = judgementChoice;
      doubles.chatChoice = { kind: "chat", provider: "anthropic", model: "claude-haiku-5-5", step: "fast" };
      doubles.judge.mockRejectedValue(timeout);
      doubles.chat.mockResolvedValue({
        ok: true,
        value: [{ ref: "e23", p: 0.95, ranked: [] }],
        provider: "anthropic",
        model: "claude-haiku-5-5",
        latencyMs: 2000,
      });
      const outcome = await locateSteps(CTX, PARAMS);
      expect(outcome).toMatchObject({ route: "chat", model: "anthropic/claude-haiku-5-5" });
      expect(outcome.reason).toBeUndefined();
      expect(outcome.note).toContain("aborted due to timeout");
      expect(outcome.decisions[0]).toMatchObject({ kind: "act", candidate: { ref: "e23" } });
      expect(doubles.logged[0]).toMatchObject({ evt: "browser-locate", route: "chat", fellback: true });
    });

    it("answers unsure for the step when there is no chat model either, and never throws", async () => {
      doubles.choice = judgementChoice;
      doubles.chatChoice = null;
      doubles.judge.mockRejectedValue(timeout);
      const outcome = await locateSteps(CTX, PARAMS);
      expect(outcome.reason).toContain("aborted due to timeout");
      expect(outcome.decisions[0]?.kind).toBe("unsure");
    });

    it("answers unsure rather than throwing when the fallback itself throws", async () => {
      doubles.choice = judgementChoice;
      doubles.chatChoice = { kind: "chat", provider: "anthropic", model: "claude-haiku-5-5", step: "fast" };
      doubles.judge.mockRejectedValue(timeout);
      doubles.chat.mockRejectedValue(new Error("the chat chain blew up"));
      const outcome = await locateSteps(CTX, PARAMS);
      expect(outcome.reason).toMatch(/aborted due to timeout.*chat route failed: the chat chain blew up/);
      expect(outcome.decisions[0]?.kind).toBe("unsure");
    });

    it("answers unsure, with both reasons, when the chat route fails too", async () => {
      doubles.choice = judgementChoice;
      doubles.chatChoice = { kind: "chat", provider: "anthropic", model: "claude-haiku-5-5", step: "fast" };
      doubles.judge.mockRejectedValue(timeout);
      doubles.chat.mockResolvedValue({ ok: false, reason: "the chat model answered 529", attempts: [] });
      const outcome = await locateSteps(CTX, PARAMS);
      expect(outcome.reason).toMatch(/aborted due to timeout.*chat route failed: the chat model answered 529/);
      expect(outcome.decisions[0]?.kind).toBe("unsure");
    });

    it("does not send a sandboxed agent's page to a chat model on a failure either way", async () => {
      doubles.choice = { kind: "chat", provider: "anthropic", model: "claude-haiku-5-5", step: "fast" };
      doubles.chat.mockResolvedValue({ ok: false, reason: "down", attempts: [] });
      const outcome = await locateSteps({ ...CTX, jailed: true }, PARAMS);
      expect(outcome.reason).toBe("down");
      expect(doubles.jobs).toHaveLength(1);
    });
  });

  describe("a lone option (live, mai, 2026-11-15: the only button on the page, at 0.30 against none)", () => {
    const LONE = [
      '- heading "Desk lamp, £24" [level=1] [ref=e1]',
      '- button "Add to basket" [ref=e2]',
      '- paragraph [ref=e3]: "Basket: empty"',
      '- textbox "Gift message" [ref=e4]: To Ada, PRIVATE-TYPED-WORDS',
    ].join("\n");
    const judgement = { kind: "judgement", provider: "typesafe", model: "jev-1.13.0", step: "judgement" };
    const answer = (ref: string, p: number) => ({
      answers: { step0: { type: "choice", choice: ref, probabilities: { [ref]: p, none: 1 - p }, confidence: p } },
    });

    it("is judged with the page's text in the state, without what its fields hold", async () => {
      doubles.choice = judgement;
      doubles.judge.mockResolvedValue(answer("e4", 0.95));
      // A click fits the button and the field; typing fits only the field, which is the step's one option.
      // Use a paraphrase rather than an exact role-and-name phrase so this exercises the lone-option judge path.
      const typing = await locateSteps(CTX, {
        steps: [{ kind: "type", find: "the note for the recipient" }],
        snapshot: LONE,
        page: { url: "https://shop.example/lamp" },
      });
      const state = doubles.judge.mock.calls[0]?.[0]?.state as { content?: string };
      expect(state.content).toContain('heading "Desk lamp, £24"');
      expect(state.content).toContain('textbox "Gift message": (filled)');
      expect(state.content).not.toContain("PRIVATE-TYPED-WORDS");
      expect(state.content).not.toContain("[ref=");
      expect(typing.decisions[0]).toMatchObject({ kind: "act", candidate: { ref: "e4" } });
    });

    it("acts on the only element a find can mean when the model is sure of it with the page in view", async () => {
      doubles.choice = judgement;
      doubles.judge.mockResolvedValue(answer("e2", 1));
      const outcome = await locateSteps(CTX, {
        steps: [{ kind: "click", find: "put the lamp in my cart" }],
        snapshot: LONE.split("\n").slice(0, 3).join("\n"),
        page: { url: "https://shop.example/lamp" },
      });
      expect(doubles.judge.mock.calls[0]?.[0]?.state).toMatchObject({
        content: expect.stringContaining("Basket: empty"),
      });
      expect(outcome.decisions[0]).toMatchObject({ kind: "act", candidate: { ref: "e2" }, via: "judgement" });
    });

    it("leaves a large page's text out, whose options carry their own surroundings", async () => {
      doubles.choice = judgement;
      doubles.judge.mockResolvedValue(answer("e4", 0.95));
      await locateSteps(CTX, {
        steps: [{ kind: "type", find: "the note for the recipient" }],
        snapshot: `${LONE}\n- paragraph [ref=e5]: ${"A long article. ".repeat(400)}`,
        page: { url: "https://shop.example/lamp" },
      });
      expect(doubles.judge.mock.calls[0]?.[0]?.state).not.toHaveProperty("content");
    });

    it("matches a single exact role-and-name phrase directly without asking the model", async () => {
      doubles.choice = judgement;
      const outcome = await locateSteps(CTX, {
        steps: [
          { kind: "click", find: "the Add to basket button" },
          { kind: "type", find: "the gift message box" },
        ],
        snapshot: LONE,
        page: { url: "https://shop.example/lamp" },
      });
      expect(doubles.judge).not.toHaveBeenCalled();
      expect(outcome).toMatchObject({
        route: "exact",
        decisions: [
          { kind: "act", candidate: { ref: "e2" }, via: "exact" },
          { kind: "act", candidate: { ref: "e4" }, via: "exact" },
        ],
      });
    });

    it("leaves the page's text out when a step has several options, so a find that fits two stays a question between them", async () => {
      doubles.choice = judgement;
      doubles.judge.mockResolvedValue(answer("e23", 0.9));
      await locateSteps(CTX, PARAMS);
      expect(doubles.judge.mock.calls[0]?.[0]?.state).not.toHaveProperty("content");
    });
  });

  it("asks no model for a step whose label matches exactly", async () => {
    doubles.choice = { kind: "judgement", provider: "typesafe", model: "jev-1.13.0", step: "judgement" };
    const outcome = await locateSteps(CTX, { ...PARAMS, steps: [{ kind: "click", find: "Save for later" }] });
    expect(doubles.judge).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ route: "exact", decisions: [{ kind: "act", via: "exact" }] });
  });

  it("locates among elements a caller read itself, under its own name, fit and bar", async () => {
    doubles.choice = { kind: "judgement", provider: "typesafe", model: "jev-1.13.0", step: "judgement" };
    doubles.judge.mockResolvedValue({
      answers: {
        step0: { type: "choice", choice: "w2", probabilities: { w2: 0.55, w3: 0.4, none: 0.05 }, confidence: 0.5 },
      },
    });
    const option = (ref: string, role: string, label: string, order: number) => ({
      ref,
      role,
      label,
      near: "",
      section: "",
      after: "",
      order,
    });
    const outcome = await locateAmong(
      CTX,
      {
        steps: [{ kind: "click", find: "keep it" }],
        candidates: [
          option("w1", "Edit", "Name", 1),
          option("w2", "Button", "Save", 2),
          option("w3", "Button", "Save as", 3),
        ],
        page: { title: "Customer - CRM", content: 'Button "Save"' },
      },
      { label: "desktop locate", evt: "desktop-locate", fits: () => true, clear: { p: 0.6, margin: 0.1 } },
    );
    expect(doubles.jobs[0]).toMatchObject({ label: "desktop locate" });
    expect(doubles.judge.mock.calls[0]?.[0]).toMatchObject({ state: { content: 'Button "Save"' } });
    // 0.55 is over the route's bar and under the caller's: not one clear winner.
    expect(outcome.decisions[0]?.kind).toBe("unsure");
    expect(doubles.logged[0]).toMatchObject({ evt: "desktop-locate" });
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
