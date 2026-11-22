import { describe, expect, it } from "vitest";
import { harnessChangeTightens as runtimeRule } from "../../runtime/src/agents/harness-permissions/settings.js";
import { harnessChangeTightens as pageCopy } from "../../ui/src/lib/harness-tightens.js";

/**
 * The agent's page says "Saving restarts its open sessions at their next message" before the person saves, from a copy
 * of the runtime's rule for a change that takes something from an open session (the UI cannot import across the wire).
 * This runs the two over every kind of change and fails when they disagree, so the line is never on a change that
 * leaves a session alone, nor missing from one that ends it.
 */

const BASE = {
  readOnly: false,
  reach: "folder" as const,
  machine: null as string | null,
  routingProfile: null as string | null,
  models: [] as string[],
  mcpServers: [] as string[],
};

const CHANGES: Array<[string, Partial<typeof BASE> | Record<string, unknown>, Partial<typeof BASE> | Record<string, unknown>]> = [
  ["nothing", {}, {}],
  ["read-only turned on", {}, { readOnly: true }],
  ["read-only turned off", { readOnly: true }, {}],
  ["computer reach dropped", { reach: "computer" }, { reach: "folder" }],
  ["computer reach added", {}, { reach: "computer" }],
  ["another machine", {}, { machine: "runner-host" }],
  ["back to this installation", { machine: "runner-host" }, {}],
  ["another routing profile", {}, { routingProfile: "gpt-coding" }],
  ["back to its harness's own profile", { routingProfile: "gpt-coding" }, {}],
  ["models narrowed from any", {}, { models: ["a/x"] }],
  ["a model removed", { models: ["a/x", "a/y"] }, { models: ["a/x"] }],
  ["a model added", { models: ["a/x"] }, { models: ["a/x", "a/y"] }],
  ["models widened to any", { models: ["a/x"] }, { models: [] }],
  ["a model swapped", { models: ["a/x"] }, { models: ["a/y"] }],
  ["a server removed", { mcpServers: ["docs"] }, {}],
  ["a server added", {}, { mcpServers: ["docs"] }],
  ["a server swapped", { mcpServers: ["docs"] }, { mcpServers: ["wiki"] }],
];

describe("the page's copy of the rule for a change that ends an open session", () => {
  it.each(CHANGES)("agrees with the runtime's for %s", (_name, before, after) => {
    const from = { ...BASE, ...before } as typeof BASE;
    const to = { ...BASE, ...after } as typeof BASE;

    expect(pageCopy(from, to)).toBe(runtimeRule(from as never, to as never));
  });

  it("is true for at least one change and false for at least one, so the table is not vacuous", () => {
    const answers = CHANGES.map(([, before, after]) => pageCopy({ ...BASE, ...before } as typeof BASE, { ...BASE, ...after } as typeof BASE));
    expect(answers).toContain(true);
    expect(answers).toContain(false);
  });
});
