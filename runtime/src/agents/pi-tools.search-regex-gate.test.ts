import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { A2aHostedAdmission } from "../a2a/conversation/hosted-turn.js";
import type { A2aGrant } from "../a2a/store/types.js";
import { createPlayerOneCodingTools } from "./pi-tools.js";
import { createHostSandboxFsBridge } from "./test-helpers/host-sandbox-fs-bridge.js";
import { createPiToolsSandboxContext } from "./test-helpers/pi-tools-sandbox-context.js";

/**
 * Which runs' `sandbox_search` takes a regular expression, decided where the
 * tools are built. Driven through the real construction site, because the
 * defect was a pattern a stranger could send: a gate proved on the tool alone
 * would not show that the jailed agent's run is built without it.
 *
 * The gate fails closed, so every case but the first is literal, and each of
 * those names one input that is missing or wrong.
 */

type Principal = "local" | "sandboxed" | "none";

const registry = vi.hoisted(() => ({ principal: "local" as Principal | null }));
const hosted = vi.hoisted(() => ({ admission: null as A2aHostedAdmission | null }));

vi.mock("./policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./policy/local-resource-principal.js")>()),
  agentPrincipalOnRegistration: () => registry.principal,
  // The answer the registry would give with no registration, for any reader
  // that asks the jail question instead.
  isAgentJailed: () => registry.principal === "sandboxed",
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

type GateCase = {
  principal: Principal | null;
  admission: A2aHostedAdmission | null;
  agentId?: string;
  sessionKey?: string;
};

/** The gate reads only the admission's kind; the grant behind it is never opened. */
const ANY_GRANT = {} as A2aGrant;

const OWN_CHAT: GateCase = { principal: "local", admission: null, agentId: "helper", sessionKey: "agent:helper:main" };

describe("sandbox_search takes a regular expression only in an unjailed agent's own chat", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-search-gate-"));
    fs.writeFileSync(path.join(root, "log.txt"), "error code 4041\n");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const CASES: Array<[string, GateCase, string]> = [
    ["an agent registered local, in its own chat", OWN_CHAT, "regex"],
    ["a jailed agent", { ...OWN_CHAT, principal: "sandboxed" }, "literal"],
    ["an agent id with no registration", { ...OWN_CHAT, principal: null }, "literal"],
    [
      "a public link, even when the registry says local",
      { ...OWN_CHAT, admission: { kind: "open", grant: ANY_GRANT } },
      "literal",
    ],
    ["a connection chat", { ...OWN_CHAT, admission: { kind: "connection", grant: ANY_GRANT } }, "literal"],
    ["a hosted chat the store will not name", { ...OWN_CHAT, admission: { kind: "unknown" } }, "literal"],
    ["a run that names no agent, whose key does", { ...OWN_CHAT, agentId: undefined }, "literal"],
    ["a session key with no agent prefix", { ...OWN_CHAT, sessionKey: "session-1" }, "literal"],
    ["another agent's session key", { ...OWN_CHAT, sessionKey: "agent:other:main" }, "literal"],
    ["no session key", { ...OWN_CHAT, sessionKey: undefined }, "literal"],
  ];

  it.each(CASES)("%s", async (_name, setup, expected) => {
    registry.principal = setup.principal;
    hosted.admission = setup.admission;
    const sandbox = createPiToolsSandboxContext({ workspaceDir: root, fsBridge: createHostSandboxFsBridge(root) });
    const tools = createPlayerOneCodingTools({
      sandbox,
      workspaceDir: root,
      agentId: setup.agentId,
      sessionKey: setup.sessionKey,
    });
    const search = tools.find((tool) => tool.name === "sandbox_search");
    expect(search).toBeDefined();

    const result = await search!.execute("t", { query: "error code \\d+", regex: true });
    expect(matchedAs(result)).toBe(expected);
  });
});
