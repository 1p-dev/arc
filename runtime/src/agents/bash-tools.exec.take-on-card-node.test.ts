import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  callGatewayTool: vi.fn(),
  listNodes: vi.fn(),
  raiseTakeOnApprovalCard: vi.fn(),
  rows: new Map<string, Record<string, unknown>>(),
}));

vi.mock("./tools/gateway.js", () => ({
  callGatewayTool: mocks.callGatewayTool,
  readGatewayCallOptions: vi.fn(() => ({})),
}));

vi.mock("./tools/nodes-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tools/nodes-utils.js")>()),
  listNodes: mocks.listNodes,
}));

vi.mock("./tools/policy/take-on-card.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tools/policy/take-on-card.js")>()),
  raiseTakeOnApprovalCard: mocks.raiseTakeOnApprovalCard,
}));

vi.mock("../config/sessions/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/sessions/store.js")>()),
  resolveSessionEntryByKey: (_storePath: string, sessionKey: string) => {
    const entry = mocks.rows.get(sessionKey);
    return entry ? { key: sessionKey, entry } : undefined;
  },
}));

vi.mock("../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: () => undefined,
  readJobScheduledJobsForSession: () => ({}),
}));

vi.mock("./policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./policy/local-resource-principal.js")>()),
  resolveAgentLocalResourcePrincipal: () => "local",
}));

import { changeMachine } from "../machines/store.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.js";
import { createExecTool } from "./bash-tools.exec.js";

const MC = "agent:main:main";
const LEAD = "agent:main:subagent:a2a-lead";

beforeEach(() => {
  vi.clearAllMocks();
  resetProcessRegistryForTests();
  mocks.rows.set(MC, { sessionId: "s-mc", ownerAuthority: true, messageOrigin: "operator" });
  mocks.rows.set(LEAD, { sessionId: "s-lead", spawnedBy: MC, messageOrigin: "operator" });
});

afterEach(() => {
  mocks.rows.clear();
});

describe("exec host=node take-on approval card computer name", () => {
  it("resolves a machines-list name via resolveExecNodeSelection so the card names the same computer the command runs on", async () => {
    mocks.listNodes.mockResolvedValue([
      {
        nodeId: "sidekick-other",
        displayName: "Other Box",
        platform: "linux",
        connected: true,
        commands: ["shell.run", "shell.close"],
      },
      {
        nodeId: "sidekick-9",
        displayName: "host.example.com",
        label: "Frank's Studio PC",
        platform: "windows",
        connected: true,
        commands: ["shell.run", "shell.close"],
      },
    ]);
    mocks.raiseTakeOnApprovalCard.mockResolvedValue("yes");
    mocks.callGatewayTool.mockResolvedValue({
      payload: {
        ok: true,
        exitCode: 0,
        timedOut: false,
        stdout: "ok\n",
        stderr: "",
        truncated: { stdout: false, stderr: false },
        totalBytes: { stdout: 3 },
        computer: { name: "Frank's Studio PC", platform: "windows" },
        shell: { name: "pwsh" },
        session: { state: "new", idleTimeoutMs: 1_800_000 },
        substitutedRefs: [],
      },
    });

    const now = Date.now();
    await changeMachine("frank-pc", () => ({
      write: {
        name: "frank-pc",
        kind: "sidekick",
        nodeId: "sidekick-9",
        setup: [],
        notes: "",
        provenance: { createdBy: "main", createdAt: now, updatedBy: "main", updatedAt: now },
      },
      result: true,
    }));

    try {
      const tool = createExecTool({
        host: "node",
        security: "full",
        ask: "off",
        agentId: "main",
        operatorDeviceTurn: {
          sessionKey: LEAD,
          agentId: "main",
          runId: "run-take-on-machines-name",
          origin: { origin: "direct", passedOn: true },
        },
      });

      await tool.execute("call-card-machines-name", {
        command: "echo ok",
        node: "frank-pc",
      });

      expect(mocks.raiseTakeOnApprovalCard).toHaveBeenCalledTimes(1);
      const cardRequest = mocks.raiseTakeOnApprovalCard.mock.calls[0]?.[0] as { line?: string };
      expect(cardRequest.line).toContain("Run this command on Frank's Studio PC: echo ok");

      const invoke = mocks.callGatewayTool.mock.calls.at(-1)?.[2] as { nodeId?: string; command?: string };
      expect(invoke.nodeId).toBe("sidekick-9");
      expect(invoke.command).toBe("shell.run");
    } finally {
      await changeMachine("frank-pc", () => ({ remove: true, result: true }));
    }
  });
});
