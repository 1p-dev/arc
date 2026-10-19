import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { A2aHostedAdmission } from "../a2a/conversation/hosted-turn.js";
import { createPlayerOneCodingTools } from "./pi-tools.js";
import { createHostSandboxFsBridge } from "./test-helpers/host-sandbox-fs-bridge.js";
import { createPiToolsSandboxContext } from "./test-helpers/pi-tools-sandbox-context.js";

/**
 * Which runs' `sandbox_search` takes a regular expression, decided where the
 * tools are built. Driven through the real construction site, because the
 * defect was a pattern a stranger could send: a gate proved on the tool alone
 * would not show that the jailed agent's run is built without it.
 */

const jail = vi.hoisted(() => ({ jailed: false }));
const hosted = vi.hoisted(() => ({ admission: null as A2aHostedAdmission | null }));

vi.mock("./policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./policy/local-resource-principal.js")>()),
  isAgentJailed: () => jail.jailed,
}));

vi.mock("../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedAdmission: () => hosted.admission,
}));

vi.mock("../infra/shell-env.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/shell-env.js")>()),
  getShellPathFromLoginShell: () => null,
}));

function matchedAs(result: AgentToolResult<unknown>): unknown {
  const block = result.content[0] as { text?: string } | undefined;
  return (JSON.parse(block?.text ?? "{}") as { matchedAs?: unknown }).matchedAs;
}

describe("sandbox_search takes a regular expression only in an unjailed agent's own chat", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-search-gate-"));
    fs.writeFileSync(path.join(root, "log.txt"), "error code 4041\n");
    jail.jailed = false;
    hosted.admission = null;
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const CASES: Array<[string, { jailed: boolean; admission: A2aHostedAdmission | null; agentId?: string }, string]> = [
    ["an unjailed agent's own chat", { jailed: false, admission: null, agentId: "helper" }, "regex"],
    ["a jailed agent", { jailed: true, admission: null, agentId: "helper" }, "literal"],
    [
      "a public link, even when the jail answers no",
      { jailed: false, admission: { kind: "unknown" }, agentId: "helper" },
      "literal",
    ],
    ["a run with no agent id", { jailed: false, admission: null }, "literal"],
  ];

  it.each(CASES)("%s", async (_name, setup, expected) => {
    jail.jailed = setup.jailed;
    hosted.admission = setup.admission;
    const sandbox = createPiToolsSandboxContext({ workspaceDir: root, fsBridge: createHostSandboxFsBridge(root) });
    const tools = createPlayerOneCodingTools({ sandbox, workspaceDir: root, agentId: setup.agentId });
    const search = tools.find((tool) => tool.name === "sandbox_search");
    expect(search).toBeDefined();

    const result = await search!.execute("t", { query: "error code \\d+", regex: true });
    expect(matchedAs(result)).toBe(expected);
  });
});
