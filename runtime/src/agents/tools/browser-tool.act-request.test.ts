import { describe, expect, it } from "vitest";
import { readActRequest, withActNote } from "./browser-tool.act-request.js";

describe("an act given as a request, with fields beside it", () => {
  it("takes the tab, the timeout and the expectation given beside the request", () => {
    expect(
      readActRequest({
        action: "act",
        targetId: "tab-2",
        timeoutMs: 5000,
        expect: "the routing page",
        request: { kind: "click", ref: "e1" },
      }),
    ).toEqual({
      request: { kind: "click", ref: "e1", targetId: "tab-2", timeoutMs: 5000, expect: "the routing page" },
    });
  });

  it.each([
    { name: "find", request: { kind: "click", find: "the Save button" } },
    { name: "steps", request: { steps: [{ kind: "click", ref: "e1" }] } },
    { name: "goal", request: { goal: "log in", doneWhen: "the dashboard is open" } },
  ])("takes the tab for a request with $name", ({ request }) => {
    expect(readActRequest({ targetId: "tab-2", request })).toEqual({ request: { ...request, targetId: "tab-2" } });
  });

  it("refuses two different tabs, naming both", () => {
    expect(() =>
      readActRequest({ targetId: "tab-1", request: { kind: "evaluate", fn: "() => 1", targetId: "tab-2" } }),
    ).toThrow('act: targetId "tab-1" and request.targetId "tab-2" name different tabs');
  });

  it("accepts the same tab twice, and an empty one on either side", () => {
    const press = { kind: "press", key: "Enter" };
    const expected = { request: { ...press, targetId: "tab-1" } };
    expect(readActRequest({ targetId: " tab-1 ", request: { ...press, targetId: "tab-1" } })).toEqual(expected);
    expect(readActRequest({ targetId: "", request: { ...press, targetId: "tab-1" } })).toEqual(expected);
    expect(readActRequest({ targetId: "tab-1", request: { ...press, targetId: "" } })).toEqual(expected);
  });

  it("never fills in what the act does, and names what was left out", () => {
    const read = readActRequest({
      kind: "evaluate",
      fn: "() => document.title",
      submit: true,
      timeoutMs: 1000,
      request: { kind: "type", ref: "e1", text: "ada", timeoutMs: 2000 },
    });
    expect(read.request).toEqual({ kind: "type", ref: "e1", text: "ada", timeoutMs: 2000 });
    expect(read.note).toContain("kind, submit, fn, timeoutMs outside it had no effect");
  });

  it("says nothing about blank fields or ones the request repeats", () => {
    const request = { kind: "select", ref: "e1", values: ["a"] };
    expect(
      readActRequest({ ...request, values: ["a"], text: "", submit: false, width: 0, modifiers: [], request }),
    ).toEqual({ request });
  });

  it("does not change the call's own arguments", () => {
    const request = { kind: "press", key: "Enter" };
    readActRequest({ targetId: "tab-1", request });
    expect(request).toEqual({ kind: "press", key: "Enter" });
  });
});

describe("an act given flat", () => {
  it("reads the fields on the call, and is absent without a kind, steps or goal", () => {
    expect(readActRequest({ action: "act", kind: "press", key: "Enter", targetId: "tab-1" })).toEqual({
      request: { kind: "press", key: "Enter", targetId: "tab-1" },
    });
    expect(readActRequest({ action: "act", targetId: "tab-1" })).toEqual({});
  });
});

describe("the note on an act's result", () => {
  it("is a line of its own after the result, and absent without a note", () => {
    const result = { content: [{ type: "text" as const, text: "page" }], details: { ok: true } };
    expect(withActNote(result, "left out")).toEqual({
      content: [
        { type: "text", text: "page" },
        { type: "text", text: "left out" },
      ],
      details: { ok: true },
    });
    expect(withActNote(result, undefined)).toBe(result);
  });
});
