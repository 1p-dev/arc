import { describe, expect, it } from "vitest";
import { assertToolArguments, TOOL_ARGUMENT_REFUSAL_CODE } from "./tool-arguments.js";
import { readPlatformRefusalCodeFromText } from "./tool-refusal.js";

/** The shape of `workspace_write_file`'s parameters that matter here. */
const WRITE_FILE = {
  name: "workspace_write_file",
  parameters: {
    type: "object",
    required: ["path", "content"],
    properties: {
      workspaceId: { type: "string" },
      path: { type: "string" },
      content: { type: "string" },
    },
  },
};

/** `memory_system_settings_set`'s parameters, as the tool declares them. */
const SETTINGS_SET = {
  name: "memory_system_settings_set",
  parameters: {
    type: "object",
    required: ["slug"],
    properties: {
      slug: { type: "string" },
      threshold_files: { type: "integer" },
      threshold_minutes: { type: "integer" },
      enabled: { type: "boolean" },
    },
  },
};

function refusalOf(run: () => unknown): { code?: string; message: string } {
  try {
    run();
  } catch (error) {
    const text = (error as Error).message;
    const parsed = JSON.parse(text) as { message: string };
    return { code: readPlatformRefusalCodeFromText(text), message: parsed.message };
  }
  throw new Error("expected a refusal");
}

describe("the schema check", () => {
  it("answers a schema failure with the coded refusal the nudge reads", () => {
    const refusal = refusalOf(() =>
      assertToolArguments(WRITE_FILE, { path: "notes.md", content: { text: "hi" }, workspaceId: "ws-1" }),
    );
    expect(refusal.code).toBe(TOOL_ARGUMENT_REFUSAL_CODE);
    expect(refusal.message).toContain("content");
    expect(refusal.message).toContain("did not run");
    // The echoed call is dropped from the sentence.
    expect(refusal.message).not.toContain("Received arguments");
  });

  it("passes arguments the schema accepts, coercion included", () => {
    expect(() => assertToolArguments(SETTINGS_SET, { slug: "team", threshold_files: "4" })).not.toThrow();
  });

  it("leaves a tool with no schema alone", () => {
    expect(() => assertToolArguments({ name: "free" }, { anything: true })).not.toThrow();
  });
});
