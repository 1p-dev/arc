import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The UI's copy of the Inbox wire types stays the runtime's contract, type for type: everything from the contract's
 * first type to its end must match. Read as text, so the UI never imports the runtime's sources (its image has none).
 */
const MARKER = "/** Entry body written as a chat message";
const RUNTIME = path.join(process.cwd(), "..", "runtime", "src", "channels", "operator", "inbox-conversation-contract.ts");
const UI = path.join(process.cwd(), "src", "gateway", "inbox-conversation-wire.ts");

function typesOf(file: string): string {
  const text = readFileSync(file, "utf8");
  const at = text.indexOf(MARKER);
  expect(at, `${file} has no "${MARKER}"`).toBeGreaterThanOrEqual(0);
  return text.slice(at);
}

describe("the UI's Inbox wire types", () => {
  it("are the runtime contract's, unchanged", () => {
    expect(typesOf(UI)).toBe(typesOf(RUNTIME));
  });
});
