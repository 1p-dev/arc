import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { invalidateAgentLocalResourcePrincipalCache } from "../../policy/local-resource-principal.js";
import { profileOfGroup, resolveTools, type ToolGroup } from "./agent-groups.js";
import { allowlistFromConfig } from "./allowlist.js";
import {
  claimOperatorTool,
  clearOperatorToolClaimsForTest,
  isOperatorToolName,
  operatorToolClaim,
  refuseOperatorToolName,
} from "./operator-tool-claims.js";
import { operatorToolRoleOf, operatorToolsGrantedInRun } from "./operator-tool-grant.js";
import { OPERATOR_TOOL_ROLES } from "./operator-tool-roles.js";

/**
 * The operator-tool grant (private-repo/1p/plans/install-extensions/, phase 3): the tools an
 * operator package's code registers reach every trusted, non-sandboxed agent,
 * narrowed by the manifest's `toolRoles`, and nothing else. These pin who is
 * granted (the role read off the stored policy), the allowlist reader's output
 * (L3) and the run's profile-step grant (L1), including the provenance rule
 * that keeps a tenant or core tool from riding a claimed name.
 */

const TOOL = "acme_status";
const PACKAGE = "acme-cloud";

type Entry = { id: string; tools?: unknown; sandbox?: unknown; runtime?: unknown };

let directory = "";
let configPath = "";
const previous: Record<string, string | undefined> = {};

/** Write the roster to disk too: the jail and import checks read the registration, not the argument. */
function useAgents(list: Entry[], defaults?: Record<string, unknown>) {
  const config = { agents: { ...(defaults ? { defaults } : {}), list } };
  fs.writeFileSync(configPath, JSON.stringify(config));
  invalidateAgentLocalResourcePrincipalCache();
  return config;
}

function allowlistOf(entry: Entry, defaults?: Record<string, unknown>): Set<string> | null {
  return allowlistFromConfig(useAgents([entry], defaults) as never, entry.id);
}

function grantedRole(entry: Entry, defaults?: Record<string, unknown>) {
  useAgents([entry], defaults);
  return operatorToolRoleOf(entry as never);
}

beforeAll(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "operator-tool-grant-"));
  configPath = path.join(directory, "1p.json");
  for (const key of ["PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_AGENT_FILES"]) {
    previous[key] = process.env[key];
  }
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  process.env.PLAYER_ONE_AGENT_FILES = "off";
});

afterEach(() => {
  clearOperatorToolClaimsForTest();
});

afterAll(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  invalidateAgentLocalResourcePrincipalCache();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("who holds an operator tool role", () => {
  it("reads each role off a profile no other role shares", () => {
    const profiles = OPERATOR_TOOL_ROLES.map((role) => profileOfGroup(role));
    expect(profiles.every(Boolean)).toBe(true);
    expect(new Set(profiles).size).toBe(OPERATOR_TOOL_ROLES.length);
  });

  it("is main, coordinator or worker for the trusted groups, and nobody else", () => {
    const cases: Array<[string, ToolGroup, string | null]> = [
      ["main", "main", "main"],
      ["coordinator", "coordinator", "coordinator"],
      ["worker", "worker", "worker"],
      ["legacy-coder", "coder", "worker"],
      ["public-help", "support", null],
      ["engram", "engram", null],
      ["passthrough", "passthrough", null],
    ];
    for (const [id, group, role] of cases) {
      expect(grantedRole({ id, tools: resolveTools(group) }), `${id} (${group})`).toBe(role);
    }
  });

  it("is nobody for a minimal profile, an exclusive allow, a deny-all or no policy at all", () => {
    expect(grantedRole({ id: "minimal", tools: { profile: "minimal" } })).toBeNull();
    expect(grantedRole({ id: "narrow", tools: { profile: "full", allow: ["read"] } })).toBeNull();
    expect(grantedRole({ id: "relay", tools: { profile: "full", deny: ["*"] } })).toBeNull();
    expect(grantedRole({ id: "unmanaged" })).toBeNull();
  });

  it("is nobody for a sandboxed agent, by its own block or the instance's default jail", () => {
    expect(grantedRole({ id: "jailed", tools: resolveTools("main"), sandbox: { mode: "all" } })).toBeNull();
    expect(grantedRole({ id: "jailed-by-default", tools: resolveTools("worker") }, { sandbox: { mode: "all" } })).toBe(
      null,
    );
    // An explicit "off" is not a jail, whatever the default says.
    expect(
      grantedRole(
        { id: "unjailed", tools: resolveTools("worker"), sandbox: { mode: "off" } },
        { sandbox: { mode: "all" } },
      ),
    ).toBe("worker");
  });

  it("is nobody for an imported agent", () => {
    expect(grantedRole({ id: "remote", tools: resolveTools("main"), runtime: { type: "a2a" } })).toBeNull();
  });
});

describe("the allowlist reader with an operator tool claimed", () => {
  it("adds it for main, coordinator and worker", () => {
    claimOperatorTool(TOOL, { packageId: PACKAGE, roles: null });
    for (const group of ["main", "coordinator", "worker"] as const) {
      expect(allowlistOf({ id: group, tools: resolveTools(group) })?.has(TOOL), group).toBe(true);
    }
  });

  it("leaves every other agent's allowlist as it was", () => {
    const entries: Array<[string, Entry]> = [
      ["support", { id: "public-help", tools: resolveTools("support") }],
      ["passthrough", { id: "passthrough", tools: resolveTools("passthrough") }],
      ["engram", { id: "engram", tools: resolveTools("engram") }],
      ["sandboxed", { id: "jailed", tools: resolveTools("support"), sandbox: { mode: "all" } }],
      ["sandboxed main policy", { id: "jailed-main", tools: resolveTools("main"), sandbox: { mode: "all" } }],
      ["minimal", { id: "minimal", tools: { profile: "minimal", alsoAllow: ["read"] } }],
      ["imported", { id: "remote", tools: resolveTools("main"), runtime: { type: "a2a" } }],
    ];
    const before = new Map(entries.map(([label, entry]) => [label, allowlistOf(entry)]));
    claimOperatorTool(TOOL, { packageId: PACKAGE, roles: null });
    for (const [label, entry] of entries) {
      expect(allowlistOf(entry), label).toEqual(before.get(label));
    }
  });

  it("follows the manifest's roles", () => {
    claimOperatorTool(TOOL, { packageId: PACKAGE, roles: ["main"] });
    expect(allowlistOf({ id: "main", tools: resolveTools("main") })?.has(TOOL)).toBe(true);
    expect(allowlistOf({ id: "coordinator", tools: resolveTools("coordinator") })?.has(TOOL)).toBe(false);
    expect(allowlistOf({ id: "worker", tools: resolveTools("worker") })?.has(TOOL)).toBe(false);
  });

  it("gives way to a tenant's per-agent deny", () => {
    claimOperatorTool(TOOL, { packageId: PACKAGE, roles: null });
    expect(allowlistOf({ id: "coordinator", tools: resolveTools("coordinator", { deny: [TOOL] }) })?.has(TOOL)).toBe(
      false,
    );
  });

  it("does not add a name nobody claimed: a tenant plugin's tool stays out of main's", () => {
    expect(allowlistOf({ id: "main", tools: resolveTools("main") })?.has("tenant_status")).toBe(false);
  });

  it("drops a claim once the name is refused as a core tool's", () => {
    claimOperatorTool(TOOL, { packageId: PACKAGE, roles: null });
    refuseOperatorToolName(TOOL);
    expect(allowlistOf({ id: "main", tools: resolveTools("main") })?.has(TOOL)).toBe(false);
    expect(claimOperatorTool(TOOL, { packageId: PACKAGE, roles: null })).toEqual({ ok: false, reason: "refused" });
  });
});

describe("claims", () => {
  it("are kept by the first package; a repeat by the same package succeeds", () => {
    expect(claimOperatorTool(TOOL, { packageId: "alpha", roles: null })).toEqual({ ok: true });
    expect(claimOperatorTool(TOOL, { packageId: "alpha", roles: ["main"] })).toEqual({ ok: true });
    expect(claimOperatorTool(TOOL, { packageId: "beta", roles: null })).toEqual({
      ok: false,
      reason: "claimed",
      claimedBy: "alpha",
    });
    expect(operatorToolClaim(TOOL)).toEqual({ packageId: "alpha", roles: ["main"] });
  });

  it("take only a name no policy can read as another tool's", () => {
    for (const name of ["acme_status", "acme-status", "a", "admin2_restart"]) {
      expect(isOperatorToolName(name), name).toBe(true);
    }
    const hostile = [
      "",
      "*",
      "Exec",
      "ACME_STATUS",
      "bash",
      "apply-patch",
      "oc_acme_status",
      "OC_exec",
      "group:plugins",
      "@none",
      "_acme",
      "1acme",
      " acme",
      "acme ",
      "acme/status",
      "../acme",
      "acme%2Fstatus",
      "ａcme",
      "acmé",
      `a${"b".repeat(64)}`,
    ];
    for (const name of hostile) {
      expect(isOperatorToolName(name), JSON.stringify(name)).toBe(false);
      expect(claimOperatorTool(name, { packageId: PACKAGE, roles: null })).toEqual({ ok: false, reason: "name" });
    }
  });
});

describe("the run's profile-step grant", () => {
  type Built = { name: string; meta?: { pluginId: string; operatorExtension?: true } };
  const operator = (name: string, pluginId = PACKAGE): Built => ({ name, meta: { pluginId, operatorExtension: true } });
  const tenant = (name: string, pluginId = "tenant-tools"): Built => ({ name, meta: { pluginId } });
  const core = (name: string): Built => ({ name });

  function grantedInRun(tools: Built[], entry: Entry, sandboxed = false): string[] {
    useAgents([entry]);
    return operatorToolsGrantedInRun({ tools, toolMeta: (tool) => tool.meta, entry: entry as never, sandboxed });
  }

  const coordinator: Entry = { id: "coordinator", tools: resolveTools("coordinator") };

  it("keeps a claimed tool built from its package's registration, sorted", () => {
    claimOperatorTool("zeta_tool", { packageId: PACKAGE, roles: null });
    claimOperatorTool(TOOL, { packageId: PACKAGE, roles: null });
    expect(grantedInRun([operator("zeta_tool"), core("read"), operator(TOOL)], coordinator)).toEqual([
      TOOL,
      "zeta_tool",
    ]);
  });

  it("never counts a tenant plugin's tool, whatever its name", () => {
    claimOperatorTool(TOOL, { packageId: PACKAGE, roles: null });
    expect(grantedInRun([tenant(TOOL)], coordinator)).toEqual([]);
    // A tenant plugin named after the package does not carry the operator provenance either.
    expect(grantedInRun([tenant(TOOL, PACKAGE)], coordinator)).toEqual([]);
  });

  it("refuses an operator-provenance tool whose name another package claimed", () => {
    claimOperatorTool(TOOL, { packageId: "alpha", roles: null });
    expect(grantedInRun([operator(TOOL, "beta")], coordinator)).toEqual([]);
  });

  it("leaves out a name a core tool or any plugin id in the run also spells", () => {
    claimOperatorTool("cron", { packageId: PACKAGE, roles: null });
    claimOperatorTool("tenant-tools", { packageId: PACKAGE, roles: null });
    claimOperatorTool(TOOL, { packageId: PACKAGE, roles: null });
    const built = [
      operator("cron"),
      core("oc_cron"),
      operator("tenant-tools"),
      tenant("tenant_status"),
      operator(TOOL),
    ];
    expect(grantedInRun(built, coordinator)).toEqual([TOOL]);
  });

  it("follows the manifest's roles and grants nothing to a sandboxed run", () => {
    claimOperatorTool(TOOL, { packageId: PACKAGE, roles: ["main"] });
    expect(grantedInRun([operator(TOOL)], { id: "main", tools: resolveTools("main") })).toEqual([TOOL]);
    expect(grantedInRun([operator(TOOL)], coordinator)).toEqual([]);
    expect(grantedInRun([operator(TOOL)], { id: "main", tools: resolveTools("main") }, true)).toEqual([]);
  });
});
