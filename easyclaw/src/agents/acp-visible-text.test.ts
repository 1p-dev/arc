import { describe, expect, it } from "vitest";
import { SILENT_REPLY_TOKEN } from "../auto-reply/tokens.js";
import { createAcpVisibleTextAccumulator } from "./acp-visible-text.js";

describe("createAcpVisibleTextAccumulator", () => {
  it("concatenates chunks of one segment without separators", () => {
    const acc = createAcpVisibleTextAccumulator();
    acc.consume("Hello");
    acc.consume(" world");
    expect(acc.finalize()).toBe("Hello world");
  });

  it("inserts a paragraph break at a marked segment boundary", () => {
    const acc = createAcpVisibleTextAccumulator();
    acc.consume("I'll create the file, run it, and report the output.");
    acc.markBoundary();
    const update = acc.consume("A `hello.py` already exists.");
    expect(update?.delta).toBe("\n\nA `hello.py` already exists.");
    acc.markBoundary();
    acc.consume("Done. Output: `Hello, world!`");
    expect(acc.finalize()).toBe(
      "I'll create the file, run it, and report the output.\n\nA `hello.py` already exists.\n\nDone. Output: `Hello, world!`",
    );
  });

  it("does not double separators when the seam already has whitespace", () => {
    const acc = createAcpVisibleTextAccumulator();
    acc.consume("First paragraph.\n\n");
    acc.markBoundary();
    acc.consume("Second paragraph.");
    expect(acc.finalize()).toBe("First paragraph.\n\nSecond paragraph.");

    const leading = createAcpVisibleTextAccumulator();
    leading.consume("First.");
    leading.markBoundary();
    leading.consume("\nSecond.");
    expect(leading.finalizeRaw()).toBe("First.\nSecond.");
  });

  it("does not separate a cumulative snapshot resend after a boundary", () => {
    const acc = createAcpVisibleTextAccumulator();
    acc.consume("Partial answer");
    acc.markBoundary();
    const update = acc.consume("Partial answer with more");
    expect(update?.delta).toBe(" with more");
    expect(acc.finalize()).toBe("Partial answer with more");
  });

  it("keeps swallowing the silent reply token before visible text", () => {
    const acc = createAcpVisibleTextAccumulator();
    expect(acc.consume(SILENT_REPLY_TOKEN)).toBeNull();
    const update = acc.consume("Actual reply");
    expect(update?.text).toBe("Actual reply");
    expect(acc.finalize()).toBe("Actual reply");
  });

  it("a boundary before any visible text inserts nothing", () => {
    const acc = createAcpVisibleTextAccumulator();
    acc.markBoundary();
    acc.consume("First text");
    expect(acc.finalize()).toBe("First text");
  });
});
