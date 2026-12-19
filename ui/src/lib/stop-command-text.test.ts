import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isStopCommandText } from "@/lib/stop-command-text";

/**
 * The UI's copy of the runtime's typed-stop test stays the runtime's: the word list, the trailing-punctuation rule
 * and the normaliser must match, text for text. Read as text, so the UI never imports the runtime's sources (its
 * image has none).
 */
const RUNTIME_SRC = path.join(process.cwd(), "..", "runtime", "src");
const UI = path.join(process.cwd(), "src", "lib", "stop-command-text.ts");

function read(file: string): string {
  return readFileSync(file, "utf8");
}

function sliceBetween(text: string, start: string, end: string, file: string): string {
  const at = text.indexOf(start);
  expect(at, `${file} has no "${start}"`).toBeGreaterThanOrEqual(0);
  const stop = text.indexOf(end, at + start.length);
  expect(stop, `${file} has no "${end}" after "${start}"`).toBeGreaterThan(at);
  return text.slice(at, stop + end.length);
}

describe("the UI's typed-stop test", () => {
  const primitivesFile = path.join(RUNTIME_SRC, "auto-reply", "reply", "abort-primitives.ts");
  const primitives = read(primitivesFile);
  const ui = read(UI);

  it("has the runtime's word list, punctuation rule and normaliser, unchanged", () => {
    for (const [start, end] of [
      ["const ABORT_TRIGGERS = new Set([", "]);"],
      ["const TRAILING_ABORT_PUNCTUATION_RE =", ";"],
      ["function normalizeAbortTriggerText(text: string): string {", "\n}"],
    ] as const) {
      expect(sliceBetween(ui, start, end, UI)).toBe(sliceBetween(primitives, start, end, primitivesFile));
    }
  });

  it("follows the runtime's rule: the enqueue stops on isChatStopCommandText, which is isAbortRequestText", () => {
    const queueFile = path.join(RUNTIME_SRC, "gateway", "server-methods", "chat-queue.ts");
    expect(read(queueFile)).toContain(
      "if ((!attachments || attachments.length === 0) && isChatStopCommandText(text)) {",
    );
    const abortFile = path.join(RUNTIME_SRC, "gateway", "chat-abort.ts");
    expect(read(abortFile)).toContain(
      "export function isChatStopCommandText(text: string): boolean {\n  return isAbortRequestText(text);\n}",
    );
    expect(sliceBetween(primitives, "export function isAbortRequestText(", "\n}", primitivesFile)).toContain(
      [
        "  const normalized = normalizeCommandBody(text, options).trim();",
        "  if (!normalized) {",
        "    return false;",
        "  }",
        "  const normalizedLower = normalized.toLowerCase();",
        "  return (",
        "    normalizedLower === \"/stop\" ||",
        "    normalizeAbortTriggerText(normalizedLower) === \"/stop\" ||",
        "    isAbortTrigger(normalizedLower)",
        "  );",
      ].join("\n"),
    );
  });

  it("reads a slash command as the runtime does: first line, the colon form, and /stop taking no arguments", () => {
    const registryFile = path.join(RUNTIME_SRC, "auto-reply", "commands-registry.ts");
    const normalizer = sliceBetween(
      read(registryFile),
      "export function normalizeCommandBody(",
      "\n}",
      registryFile,
    );
    expect(normalizer).toContain("const singleLine = newline === -1 ? trimmed : trimmed.slice(0, newline).trim();");
    expect(normalizer).toContain("const colonMatch = singleLine.match(/^\\/([^\\s:]+)\\s*:(.*)$/);");
    const dataFile = path.join(RUNTIME_SRC, "auto-reply", "commands-registry.data.ts");
    expect(read(dataFile)).toContain(
      [
        "      key: \"stop\",",
        "      nativeName: \"stop\",",
        "      description: \"Stop the current run.\",",
        "      textAlias: \"/stop\",",
        "      category: \"session\",",
        "    }),",
      ].join("\n"),
    );
  });

  it("knows a stop from an ordinary message", () => {
    for (const text of ["stop", "Stop!", "  STOP.  ", "/stop", "/STOP", "/stop:", "/stop.", "/stop\nand more", "please stop", "stop\nplease", "стоп", "wait…", "stop don’t do anything"]) {
      expect(isStopCommandText(text), text).toBe(true);
    }
    for (const text of ["stop the music playing", "/stop now", "/stopwatch", "wait for the tests", "", "  ", "/compact", "/new"]) {
      expect(isStopCommandText(text), text).toBe(false);
    }
  });
});
