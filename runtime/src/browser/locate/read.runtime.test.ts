/**
 * The reader's side call: the model choice under the browser-locate scope, a
 * sandboxed agent kept off judgement vendors, each route's answer used, and a
 * log line with counts but never the question or the page.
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
import { readPage } from "./read.runtime.js";

const SNAPSHOT = [
  '- heading "Price Total" [level=2] [ref=e2]',
  "- generic [ref=e3]: SECRET-PAGE-WORDS Item total: $45.98",
].join("\n");
const PARAMS = { question: "what do I owe", snapshot: SNAPSHOT, page: { url: "https://shop.example/checkout" } };
const CTX = { agentId: "main", sessionKey: "agent:main:aa:one" };
const JEV = { kind: "judgement", provider: "typesafe", model: "jev-1.13.0", step: "judgement" };

beforeEach(() => {
  doubles.jobs.length = 0;
  doubles.logged.length = 0;
  doubles.choice = null;
  doubles.judge.mockReset();
  doubles.chat.mockReset();
});

describe("readPage", () => {
  it("chooses its model under the browser-locate scope, and keeps a sandboxed agent off judgement models", async () => {
    await readPage({ ...CTX, jailed: true }, PARAMS);
    expect(doubles.jobs).toEqual([{ scope: BROWSER_LOCATE_ROUTING_SCOPE, label: "browser read", judgement: false }]);
    await readPage(CTX, PARAMS);
    expect(doubles.jobs[1]).toMatchObject({ judgement: true });
  });

  it("returns the passage the judgement model picks", async () => {
    doubles.choice = JEV;
    doubles.judge.mockResolvedValue({
      provider: "typesafe",
      model: "jev-1.13.0",
      answers: { read: { type: "choice", choice: "p0", probabilities: { p0: 0.96, none: 0.04 }, confidence: 0.9 } },
      latencyMs: 180,
    });
    const outcome = await readPage(CTX, PARAMS);
    expect(doubles.judge.mock.calls[0]?.[0]).toMatchObject({ model: "typesafe/jev-1.13.0" });
    expect(outcome).toMatchObject({ route: "judgement", model: "typesafe/jev-1.13.0", calls: 1 });
    expect(outcome.found).toMatchObject({ kind: "found", p: 0.96 });
    expect(outcome.found.kind === "found" && outcome.found.passages[0]?.text).toContain("Item total: $45.98");
  });

  it("says why when the judgement model fails", async () => {
    doubles.choice = JEV;
    doubles.judge.mockRejectedValue(new Error("typesafe answered 401"));
    expect((await readPage(CTX, PARAMS)).found).toEqual({ kind: "unread", reason: "typesafe answered 401" });
  });

  it("uses the chat model's pick when no judgement model is connected", async () => {
    doubles.choice = { kind: "chat", provider: "anthropic", model: "claude-haiku-5-5", step: "fast" };
    doubles.chat.mockImplementation(
      async (_ctx: unknown, _choice: unknown, job: { read: (text: string) => unknown }) => ({
        ok: true,
        value: job.read('{"passages": ["p0"], "p": 0.9}'),
        provider: "anthropic",
        model: "claude-haiku-5-5",
        latencyMs: 4000,
      }),
    );
    const outcome = await readPage(CTX, PARAMS);
    expect(outcome).toMatchObject({ route: "chat", model: "anthropic/claude-haiku-5-5", found: { kind: "found" } });
  });

  it("does not read without a model, and says so", async () => {
    expect((await readPage(null, PARAMS)).found.kind).toBe("unread");
    expect(await readPage(CTX, PARAMS)).toMatchObject({ route: "none", found: { kind: "unread" } });
  });

  it("logs counts and timings, never the question or the page", async () => {
    doubles.choice = JEV;
    doubles.judge.mockResolvedValue({
      provider: "typesafe",
      model: "jev-1.13.0",
      answers: { read: { type: "choice", choice: "none", probabilities: { p0: 0.02, none: 0.98 }, confidence: 0.9 } },
      latencyMs: 180,
    });
    await readPage(CTX, PARAMS);
    expect(doubles.logged).toHaveLength(1);
    expect(doubles.logged[0]).toMatchObject({ evt: "browser-read", route: "judgement", found: "nothing", passages: 1 });
    const line = JSON.stringify(doubles.logged[0]);
    expect(line).not.toContain("what do I owe");
    expect(line).not.toContain("SECRET-PAGE-WORDS");
    expect(line).not.toContain("45.98");
  });
});
