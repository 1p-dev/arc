/**
 * A snapshot with `read` (private-repo/1p/plans/browser-locate/, layer 3): the page goes to
 * a side call and the agent reads the passage that answers its question. The
 * snapshot and the reader are fakes.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReadOutcome, ReadParams } from "../../browser/locate/read.runtime.js";
import { __testing, executeRead, readQuestion } from "./browser-tool.read.js";

const SNAPSHOT = [
  "- main [ref=e8]:",
  '  - textbox "Postcode" [ref=e20]',
  '  - button "Continue to payment" [ref=e23]',
  "  - paragraph [ref=e33]: PRIVATE-PAGE-TEXT closing your account deletes your order history.",
].join("\n");

const snapshots: unknown[] = [];

afterEach(() => {
  snapshots.length = 0;
  __testing.setDepsForTest(null);
});

const textOf = (result: Awaited<ReturnType<typeof executeRead>>) =>
  result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");

describe("a snapshot that asks a question", () => {
  function scriptReader(outcome: ReadOutcome) {
    const asked: ReadParams[] = [];
    __testing.setDepsForTest({
      takeSnapshot: vi.fn(async (place: unknown) => {
        snapshots.push(place);
        return { snapshot: SNAPSHOT, url: "https://shop.example/checkout", targetId: "tab-1" };
      }),
      readPage: vi.fn(async (_ctx: unknown, params: ReadParams) => {
        asked.push(params);
        return outcome;
      }),
    });
    return asked;
  }

  const read = (question: string) =>
    executeRead({
      question,
      targetId: "tab-1",
      baseUrl: "http://browser",
      profile: "player-one",
      proxyRequest: null,
      locate: null,
    });

  it("returns the passage that answers, not the page", async () => {
    const asked = scriptReader({
      found: { kind: "found", passages: [{ id: "p2", text: "Postcode · Continue to payment" }], p: 0.93 },
      route: "judgement",
      model: "typesafe/jev-1.13.0",
      passages: 4,
      calls: 1,
    });
    const result = await read("where does the postcode go");
    expect(asked).toEqual([
      { question: "where does the postcode go", snapshot: SNAPSHOT, page: { url: "https://shop.example/checkout" } },
    ]);
    expect(snapshots[0]).toMatchObject({ targetId: "tab-1", profile: "player-one" });
    const text = textOf(result);
    expect(text).toContain(
      'Read "where does the postcode go" on https://shop.example/checkout (typesafe/jev-1.13.0, 0.93):\nPostcode · Continue to payment',
    );
    expect(text).not.toContain("PRIVATE-PAGE-TEXT");
    expect(text).toMatch(/Source: Browser/);
    expect(result.details).toMatchObject({ ok: true, targetId: "tab-1", read: { found: "found", p: 0.93 } });
  });

  it("says when nothing on the page answers", async () => {
    scriptReader({
      found: { kind: "nothing", p: 0.03 },
      route: "judgement",
      model: "typesafe/jev-1.13.0",
      passages: 4,
      calls: 1,
    });
    const result = await read("the delivery date");
    expect(textOf(result)).toContain('Nothing on https://shop.example/checkout answers "the delivery date"');
    expect(result.details).toMatchObject({ ok: false, read: { found: "nothing" } });
  });

  it.each([
    [{ read: "" }, "read asks a question"],
    [{ read: 3 }, "read asks a question"],
    [{ read: "x".repeat(301) }, "at most 300 characters"],
  ])("refuses %j", (params, message) => {
    expect(() => readQuestion(params as Record<string, unknown>)).toThrow(message);
  });

  it("reads no question from a snapshot without one", () => {
    expect(readQuestion({ action: "snapshot" })).toBeUndefined();
  });
});
