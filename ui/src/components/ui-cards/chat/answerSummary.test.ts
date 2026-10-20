// What an answer row calls a field and how it shows a value (chat/answerSummary.ts). The canon gives an input a label
// (the question, up to 400 characters) and a description (the help under it); the row reads the label only, and keeps
// the label's own words when an agent wrote its help into it (operator, 2026-10-20).
import { describe, expect, it } from "vitest";
import { answerValue, describeUiResponse, shortFieldLabel } from "./answerSummary";
import { parseUiResponseEntry } from "./uiResponseEntry";

describe("a field's short label", () => {
  it("keeps the label's own words, never the help written after them", () => {
    expect(shortFieldLabel("Private key: open the .pem file in a text editor and paste all of it, including the BEGIN and END lines")).toBe("Private key");
    expect(shortFieldLabel("Application ID (from the Sample Banking control panel)")).toBe("Application ID");
    expect(shortFieldLabel("API token - create one under Settings, then Tokens")).toBe("API token");
    expect(shortFieldLabel("API token — create one under Settings")).toBe("API token");
    expect(shortFieldLabel("Your email. We send the receipt there.")).toBe("Your email");
    expect(shortFieldLabel("What should I call you? It goes on the invoice.")).toBe("What should I call you?");
  });

  it("reads the full-width marks the same, so a label in any language is cut alike", () => {
    expect(shortFieldLabel("アプリケーションID：管理画面からコピーしてください")).toBe("アプリケーションID");
    expect(shortFieldLabel("秘密鍵。PEMファイルの中身をすべて貼り付けてください")).toBe("秘密鍵");
    expect(shortFieldLabel("お名前？請求書に載ります")).toBe("お名前？");
  });

  it("leaves a short label whole, a short bracket (a unit or a format) included", () => {
    expect(shortFieldLabel("Your name")).toBe("Your name");
    expect(shortFieldLabel("Budget (EUR)")).toBe("Budget (EUR)");
    expect(shortFieldLabel("Start date (YYYY-MM-DD)")).toBe("Start date (YYYY-MM-DD)");
    expect(shortFieldLabel("Wi-Fi password")).toBe("Wi-Fi password");
    expect(shortFieldLabel("Config file path (e.g. ~/.config/app.toml)")).toBe("Config file path");
    // A mark inside a short bracket never ends the label.
    expect(shortFieldLabel("Company (e.g. Acme)")).toBe("Company (e.g. Acme)");
  });

  it("cuts a long question at a word, never mid-word, and never past forty characters", () => {
    const short = shortFieldLabel("Which of these should I book for you, and should I use the company card");
    expect(short).toBe("Which of these should I book for you…");
    expect(short.length).toBeLessThanOrEqual(40);
    expect(shortFieldLabel("  Spaced\n  out   label  ")).toBe("Spaced out label");
  });
});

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
