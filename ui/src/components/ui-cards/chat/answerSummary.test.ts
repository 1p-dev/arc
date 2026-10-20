// How an answer row shows a value (chat/answerSummary.ts). What it calls a field is readBack.ts's, pinned in
// readBack.test.ts.
import { describe, expect, it } from "vitest";
import { answerValue, describeUiResponse } from "./answerSummary";
import { parseUiResponseEntry } from "./uiResponseEntry";

describe("a value in an answer row", () => {
  it("shows the first line of a value of several lines, marked, never the lines expanded", () => {
    expect(answerValue("-----BEGIN PUBLIC KEY-----\nnot-a-real-key-body\n-----END PUBLIC KEY-----")).toBe("-----BEGIN PUBLIC KEY----- …");
    expect(answerValue("\n\n  one line  \n")).toBe("one line");
  });

  it("caps a value too long for a row at a word", () => {
    const long = answerValue("word ".repeat(100));
    expect(long.length).toBeLessThanOrEqual(200);
    expect(long.endsWith("…")).toBe(true);
    // An id with no spaces is cut where the cap falls.
    expect(answerValue("x".repeat(300))).toBe(`${"x".repeat(199)}…`);
  });

  it("draws a pasted key in a plain text field as its first line in the receipt and the plain text", () => {
    const pem = "-----BEGIN PUBLIC KEY-----\nnot-a-real-key-body\n-----END PUBLIC KEY-----";
    const entry = parseUiResponseEntry("Server: submit", {
      uiResponse: { uiId: "ui_abcdefghijklmnopqrst", action: "submit", round: 1, revision: 1, values: { "answers/host": "host.example.com", "answers/public_key": pem } },
    })!;
    const summary = describeUiResponse(entry, null);
    expect(summary.rows).toEqual([
      { label: "Host", value: "host.example.com" },
      { label: "Public key", value: "-----BEGIN PUBLIC KEY----- …" },
    ]);
    expect(summary.text).toBe("Server\nHost: host.example.com\nPublic key: -----BEGIN PUBLIC KEY----- …");
  });
});
