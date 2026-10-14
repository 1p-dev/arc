/**
 * Characterisation pins for the pure resolvers and the approval revalidation in
 * `vault-access.ts`, written by chunk 18 before the module moves into the
 * runtime. `vault-tools.test.ts` drives this module through the two tools, so
 * it covers the surface gates and one composite revalidation case; the agent
 * and project resolvers, the default-agent fallback and each of the seven
 * refusal reasons had no case of their own.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { invalidateSandboxCache } from "../../runtime/src/agents/sandbox/sandboxed-agents.js";
import type { VaultAccessRequest } from "../../runtime/src/vault/types.js";
import {
  isVaultAgentSurfaceAllowed,
  isVaultManagementSurfaceAllowed,
  resolveConfiguredVaultAgentId,
  resolveDefaultAgentId,
  resolveVaultProjectId,
  validateVaultAccessRequestIdentities,
  type VaultToolContext,
} from "../../runtime/src/vault/access.js";

const PROJECTS = new Map([
  ["project-a", "project-a"],
  ["Project A", "project-a"],
  ["project-b", "project-b"],
]);

const resolveProjectId = (value: string) => PROJECTS.get(value);

const config = {
  agents: {
    list: [
      { id: "main", name: "Alice", default: true },
      { id: "worker-a", name: "Ada" },
      { id: "worker-b", name: "Ada" },
      { id: "jailed", sandbox: { mode: "all" as const } },
      { id: "passthrough" },
    ],
  },
};

function request(overrides: {
  requester?: Partial<VaultAccessRequest["requester"]>;
  target?: Partial<VaultAccessRequest["target"]>;
}): VaultAccessRequest {
  return {
    requester: {
      principalType: "agent",
      principalId: "main",
      projectId: "project-a",
      ...overrides.requester,
    },
    target: {
      principalType: "agent",
      principalId: "worker-a",
      projectId: "project-a",
      ...overrides.target,
    },
  } as VaultAccessRequest;
}

let root: string;
let previousConfigPath: string | undefined;
let previousStateDir: string | undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-access-resolution-"));
  previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(root, "1p.json");
  process.env.PLAYER_ONE_STATE_DIR = root;
  fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, JSON.stringify(config));
  invalidateSandboxCache();
});

afterEach(() => {
  invalidateSandboxCache();
  if (previousConfigPath === undefined) delete process.env.PLAYER_ONE_CONFIG_PATH;
  else process.env.PLAYER_ONE_CONFIG_PATH = previousConfigPath;
  if (previousStateDir === undefined) delete process.env.PLAYER_ONE_STATE_DIR;
  else process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  fs.rmSync(root, { recursive: true, force: true });
});

describe("resolveDefaultAgentId", () => {
  it("takes the entry flagged default, falls back to main, and ignores a blank id", () => {
    expect(resolveDefaultAgentId(config)).toBe("main");
    expect(
      resolveDefaultAgentId({ agents: { list: [{ id: "coordinator", default: true }] } }),
    ).toBe("coordinator");
    expect(resolveDefaultAgentId({ agents: { list: [{ id: "worker-a" }] } })).toBe("main");
    expect(resolveDefaultAgentId({ agents: { list: [{ id: "  ", default: true }] } })).toBe("main");
    expect(resolveDefaultAgentId(undefined)).toBe("main");
    expect(resolveDefaultAgentId({})).toBe("main");
  });
});

describe("resolveConfiguredVaultAgentId", () => {
  it("prefers an exact id, then the default id, then exactly one display name", () => {
    expect(resolveConfiguredVaultAgentId(config, "worker-a")).toBe("worker-a");
    expect(resolveConfiguredVaultAgentId(config, "  worker-a  ")).toBe("worker-a");
    expect(resolveConfiguredVaultAgentId(config, "Alice")).toBe("main");
    expect(resolveConfiguredVaultAgentId(config, "alice")).toBe("main");
  });

  it("refuses an ambiguous display name rather than picking one", () => {
    // "Ada" is the name of both worker-a and worker-b.
    expect(resolveConfiguredVaultAgentId(config, "Ada")).toBeUndefined();
    // Control: one of the two, by id, still resolves.
    expect(resolveConfiguredVaultAgentId(config, "worker-b")).toBe("worker-b");
  });

  it("resolves the default agent id even when no entry carries it", () => {
    expect(resolveConfiguredVaultAgentId({ agents: { list: [] } }, "main")).toBe("main");
    expect(resolveConfiguredVaultAgentId({ agents: { list: [] } }, "worker-a")).toBeUndefined();
  });

  it("returns undefined for an empty or blank value", () => {
    expect(resolveConfiguredVaultAgentId(config, "")).toBeUndefined();
    expect(resolveConfiguredVaultAgentId(config, "   ")).toBeUndefined();
  });
});

describe("resolveVaultProjectId", () => {
  it("trims, delegates and returns undefined for a blank value", () => {
    expect(resolveVaultProjectId("Project A", resolveProjectId)).toBe("project-a");
    expect(resolveVaultProjectId("  project-b  ", resolveProjectId)).toBe("project-b");
    expect(resolveVaultProjectId("", resolveProjectId)).toBeUndefined();
    expect(resolveVaultProjectId("   ", resolveProjectId)).toBeUndefined();
    expect(resolveVaultProjectId("unknown", resolveProjectId)).toBeUndefined();
  });

  it("propagates an explicit resolver's throw; only the DEFAULT resolver swallows", () => {
    // Measured, not assumed: the try/catch lives in `defaultProjectIdResolver`,
    // not in `resolveVaultProjectId`. A caller that passes its own resolver owns
    // its failures, and `oc_vault` relies on the default's swallow when the
    // project store is unavailable. Both halves are pinned so a later tidy that
    // moves the catch one level out is a visible change.
    const thrower = () => {
      throw new Error("project store unavailable");
    };
    expect(() => resolveVaultProjectId("project-a", thrower)).toThrow("project store unavailable");
    // The default resolver reaches the real project store. With no project of
    // that name it answers undefined rather than throwing.
    expect(resolveVaultProjectId("no-such-project-18-pin")).toBeUndefined();
  });
});

describe("validateVaultAccessRequestIdentities", () => {
  it("accepts a request whose requester and target are both current", () => {
    expect(validateVaultAccessRequestIdentities(config, request({}), resolveProjectId)).toEqual({
      ok: true,
    });
  });

  it("returns one named reason for each way an identity can have gone stale", () => {
    const cases: Array<[string, VaultAccessRequest]> = [
      [
        "requester_invalid",
        request({ requester: { principalType: "project", principalId: "project-a" } }),
      ],
      ["requester_invalid", request({ requester: { principalId: "" } })],
      ["requester_invalid", request({ requester: { projectId: undefined } })],
      ["requester_agent_not_found", request({ requester: { principalId: "retired" } })],
      ["requester_project_not_found", request({ requester: { projectId: "deleted" } })],
      ["target_project_not_found", request({ target: { projectId: "deleted" } })],
      ["target_project_not_found", request({ target: { projectId: undefined } })],
      ["target_invalid", request({ target: { principalId: "" } })],
      ["target_agent_not_found", request({ target: { principalId: "retired" } })],
      [
        "target_project_mismatch",
        request({ target: { principalType: "project", principalId: "project-b" } }),
      ],
      ["target_invalid", request({ target: { principalType: "operator" } })],
    ];
    for (const [reason, input] of cases) {
      expect(validateVaultAccessRequestIdentities(config, input, resolveProjectId), reason).toEqual(
        { ok: false, reason },
      );
    }
  });

  it("accepts a project target that names its own project, and trusted-agents with no id", () => {
    expect(
      validateVaultAccessRequestIdentities(
        config,
        request({ target: { principalType: "project", principalId: "project-a" } }),
        resolveProjectId,
      ),
    ).toEqual({ ok: true });
    expect(
      validateVaultAccessRequestIdentities(
        config,
        request({ target: { principalType: "trusted-agents", principalId: undefined } }),
        resolveProjectId,
      ),
    ).toEqual({ ok: true });
  });
});

describe("the two surface gates", () => {
  const context = (overrides: Partial<VaultToolContext> = {}): VaultToolContext => ({
    agentId: "worker-a",
    sessionKey: "agent:worker-a:test:vault",
    projectId: "project-a",
    config,
    ...overrides,
  });

  it("keeps the management surface to an owner on the authenticated operator transport", () => {
    expect(
      isVaultManagementSurfaceAllowed(context({ senderIsOwner: true, operatorUi: true })),
    ).toBe(true);
    expect(
      isVaultManagementSurfaceAllowed(context({ senderIsOwner: true, operatorUi: false })),
    ).toBe(false);
    expect(
      isVaultManagementSurfaceAllowed(context({ senderIsOwner: false, operatorUi: true })),
    ).toBe(false);
    expect(isVaultManagementSurfaceAllowed(context())).toBe(false);
    // Both flags are compared with ===, so a truthy value is not enough.
    expect(
      isVaultManagementSurfaceAllowed(
        context({ senderIsOwner: "yes" as unknown as boolean, operatorUi: true }),
      ),
    ).toBe(false);
  });

  it("keeps the agent surface away from passthrough, a blank id and a sandboxed agent", () => {
    expect(isVaultAgentSurfaceAllowed(context())).toBe(true);
    expect(isVaultAgentSurfaceAllowed(context({ agentId: "passthrough" }))).toBe(false);
    expect(isVaultAgentSurfaceAllowed(context({ agentId: "  " }))).toBe(false);
    expect(isVaultAgentSurfaceAllowed(context({ agentId: undefined }))).toBe(false);
    expect(isVaultAgentSurfaceAllowed(context({ agentId: "jailed" }))).toBe(false);
  });
});
