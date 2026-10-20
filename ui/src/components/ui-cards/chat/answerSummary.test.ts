// How an answer row shows a value (chat/answerSummary.ts). What it calls a field is readBack.ts's, pinned in
// readBack.test.ts.
import { describe, expect, it } from "vitest";
import type { CardRecord } from "../host/cardRecord";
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

// The long vault field (VaultField variant longText) takes a key of several lines; its receipt reads as every vault
// field's does, the lock and the marker, never the key, its ticket or its vault reference (operator, 2026-10-20).
describe("a long vault field in an answer row", () => {
  it("reads as the vault marker under its short label, never the reference or a line of the key", () => {
    const ref = { source: "vault", provider: "player-one", id: "item-0000" };
    const record = {
      title: "Sample Banking",
      finalActions: ["save"],
      data: {},
      spec: {
        components: [
          { id: "root", component: "FormFlow", action: { event: { name: "save" } }, children: ["app", "key"] },
          { id: "app", component: "TextField", label: "Application ID", value: { path: "/answers/app" } },
          { id: "key", component: "VaultField", variant: "longText", kind: "private-key", label: "Private key: the whole .pem file", value: { path: "/__vault/sample-banking-key" } },
        ],
      },
    } as unknown as CardRecord;
    const entry = parseUiResponseEntry("Sample Banking: save", {
      uiResponse: { uiId: "ui_abcdefghijklmnopqrst", action: "save", round: 1, revision: 1, values: { "answers/app": "app-1", "__vault/sample-banking-key": ref } },
    })!;
    const summary = describeUiResponse(entry, record);
    expect(summary.rows).toEqual([
      { label: "Application ID", value: "app-1" },
      { label: "Private key", value: "Saved to vault", secret: true },
    ]);
    expect(summary.text).toBe("Sample Banking\nApplication ID: app-1\nPrivate key: Saved to vault");
    expect(JSON.stringify(summary)).not.toContain(ref.id);
  });
});
