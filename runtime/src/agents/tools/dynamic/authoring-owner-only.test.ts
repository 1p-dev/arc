/**
 * The tools that change what the dynamic catalogue holds or grants are
 * owner-only (review of the jail floor trim follow-ups, 2026-10-20,
 * should-fix 2). The jail's ceiling is the floor plus what the catalogue
 * grants a jailed agent, so a turn on one of main's channels that somebody
 * other than the operator drives must not be offered them.
 */
import { describe, expect, it } from "vitest";
import { applyOwnerOnlyToolPolicy } from "../../tool-policy.js";
import type { AnyAgentTool } from "../common.js";
import {
  createToolCreateTool,
  createToolListTool,
  createToolReachableTool,
  createToolRetireTool,
  createToolSandboxMigrateTool,
  createToolSecretDeleteTool,
  createToolSecretListTool,
  createToolSecretSetTool,
  createToolTestTool,
  createToolUpdateTool,
} from "./tool-create.js";

const api = { registerTool: () => {}, logger: { info: () => {}, warn: () => {} } } as never;

const CHANGES_THE_CATALOGUE = [
  createToolCreateTool("main", api),
  createToolUpdateTool("main", api),
  createToolRetireTool("main"),
  createToolTestTool("main", api),
  createToolSecretSetTool("main"),
  createToolSecretDeleteTool("main"),
  createToolSandboxMigrateTool("main", api),
] as unknown as AnyAgentTool[];

const READS_ONLY = [
  createToolListTool(),
  createToolSecretListTool("main"),
  createToolReachableTool("main"),
] as unknown as AnyAgentTool[];

describe("dynamic tool authoring", () => {
  it("is owner-only for every tool that changes the catalogue or its secrets", () => {
    for (const tool of CHANGES_THE_CATALOGUE) {
      expect(tool.ownerOnly, tool.name).toBe(true);
    }
  });

  it("is not offered to a turn somebody other than the operator drives", () => {
    const names = applyOwnerOnlyToolPolicy([...CHANGES_THE_CATALOGUE, ...READS_ONLY], false).map((tool) => tool.name);
    expect(names.toSorted()).toEqual(READS_ONLY.map((tool) => tool.name).toSorted());
    // THE CONTROL: the operator's own turn keeps every one of them.
    expect(applyOwnerOnlyToolPolicy([...CHANGES_THE_CATALOGUE, ...READS_ONLY], true)).toHaveLength(10);
  });
});
