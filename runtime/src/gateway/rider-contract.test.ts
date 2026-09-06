import { describe, expect, it } from "vitest";
import { resolveExecHostRouting } from "../agents/bash-tools.exec-host-routing.js";
import { declaresVaultSubstitute, prepareNodeShellSecrets } from "../agents/bash-tools.exec-node-shell-vault.js";
import type { EasyConfig } from "../config/config.js";
import {
  NODE_OBSERVE_COMMANDS,
  NODE_SHELL_CLOSE_COMMAND,
  NODE_SHELL_COMMANDS,
  NODE_SHELL_RUN_COMMAND,
} from "../infra/node-commands.js";
import {
  RIDER_CLIENT,
  RIDER_DEFAULT_NODE_HOST_POLICY,
  RIDER_DESKTOP_PLATFORM_WIRE_NAMES,
  RIDER_DESKTOP_PLATFORMS,
  RIDER_FILE_ACCESS,
  RIDER_FILES_CAP_PREFIX,
  RIDER_GATEWAY_METHODS,
  RIDER_MODE_CAP_PREFIX,
  RIDER_MODES,
  RIDER_TOOL_CAP_PREFIX,
  RIDER_TOOLS,
  RIDER_VAULT_SUBSTITUTE_CAP,
  RIDER_VERB_MODE_WIRE,
  RIDER_VERBS,
  RIDER_VERBS_BY_MODE,
} from "../infra/rider-contract.js";
import type { NodeListNode } from "../shared/node-list-types.js";
import { isDualRoleMethod, isNodeRoleMethod } from "./method-scopes.js";
import { isNodeCommandAllowed, resolveNodeCommandAllowlist } from "./node-command-policy.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "./protocol/client-info.js";
import { validateConnectParams } from "./protocol/index.js";
import { isRoleAuthorizedForMethod, parseGatewayRole } from "./role-policy.js";

/**
 * The five gates an Easy Rider verb passes, held against the one contract.
 *
 * Each is maintained in its own file, and each was hit on its own day: the
 * connect schema fields, the node role's method allowlist, the per-platform
 * command allowlist, exec host routing and the Vault node guard. A verb added
 * to four of them and missed in the fifth does not look like a missing entry to
 * the operator, it looks like a broken companion, so every assertion here names
 * the gate it is guarding.
 *
 * The companion's side of the same contract is pinned in the easy-rider
 * repository by `core/crates/core/tests/contract.rs`. Both change together.
 */

const GATE_CONNECT = "gate 1 (connect schema: gateway/protocol/schema/frames.ts)";
const GATE_ROLE = "gate 2 (node role methods: gateway/method-scopes.ts, role-policy.ts)";
const GATE_COMMANDS = "gate 3 (per-platform command allowlist: gateway/node-command-policy.ts)";
const GATE_HOST = "gate 4 (exec host routing: agents/bash-tools.exec-host-routing.ts)";
const GATE_VAULT = "gate 5 (Vault node guard: agents/bash-tools.exec-node-shell-vault.ts)";

const EMPTY_CONFIG: EasyConfig = {};

/** Node metadata as it reaches the policy, for every platform a companion runs on. */
const DESKTOP_NODES = RIDER_DESKTOP_PLATFORMS.map((id) => ({
  id,
  platform: RIDER_DESKTOP_PLATFORM_WIRE_NAMES[id],
  deviceFamily: "desktop",
}));

/** Everything a companion is not. None of these may be sent a Rider verb. */
const NOT_DESKTOP = [
  { id: "ios", platform: "ios 26.0", deviceFamily: "iPhone" },
  { id: "android", platform: "android 16", deviceFamily: "Android" },
  { id: "unknown", platform: "totally-unheard-of", deviceFamily: "" },
  { id: "absent", platform: undefined, deviceFamily: undefined },
];

function connectParamsFromRiderCore(overrides: Record<string, unknown> = {}) {
  // The shape `ClientConfig` produces in the Rider core, field for field:
  // core/crates/gateway/src/driver/connect_params.rs.
  return {
    minProtocol: 3,
    maxProtocol: 3,
    client: {
      id: RIDER_CLIENT.id,
      displayName: "Frank's PC",
      version: "0.1.0",
      platform: RIDER_DESKTOP_PLATFORM_WIRE_NAMES.windows,
      deviceFamily: "desktop",
      mode: RIDER_CLIENT.mode,
    },
    caps: [RIDER_VAULT_SUBSTITUTE_CAP, `${RIDER_MODE_CAP_PREFIX}full-access`],
    commands: [...RIDER_VERBS],
    role: RIDER_CLIENT.role,
    scopes: [],
    device: {
      id: "device-1",
      publicKey: "cHVibGlj",
      signature: "c2ln",
      signedAt: 1_757_000_000_000,
      nonce: "nonce-1",
    },
    auth: { bootstrapToken: "boot-1" },
    ...overrides,
  };
}

describe("the Easy Rider contract", () => {
  it("lists every verb it serves under exactly one mode", () => {
    const grouped = [
      ...RIDER_VERBS_BY_MODE.off,
      ...RIDER_VERBS_BY_MODE.observe,
      ...RIDER_VERBS_BY_MODE.control,
      ...RIDER_VERBS_BY_MODE.advanced,
      ...RIDER_VERBS_BY_MODE.fullAccess,
    ];
    expect(new Set(grouped).size, "a verb belongs to one mode, not two").toBe(grouped.length);
    expect(RIDER_VERBS.toSorted()).toEqual(grouped.toSorted());
    // Off admits nothing, on the companion and here.
    expect(RIDER_VERBS_BY_MODE.off).toEqual([]);
    expect(Object.keys(RIDER_VERB_MODE_WIRE).toSorted()).toEqual(Object.keys(RIDER_VERBS_BY_MODE).toSorted());
  });

  it("carries the Files verbs as their own mode, which Full access inherits", () => {
    // The wire contract of `planning/easy-rider/PLAN.md` section 6. Advanced
    // access is the checklist mode, so its verbs are a list of their own rather
    // than folded into Control: a connection can have Files ticked and Act not.
    expect([...RIDER_VERBS_BY_MODE.advanced]).toEqual(["fs.list", "fs.stat", "fs.read", "fs.write"]);
    for (const verb of RIDER_VERBS_BY_MODE.advanced) {
      expect(RIDER_VERBS, `${verb} is served by every companion, whatever mode it is in`).toContain(verb);
    }
    expect(RIDER_MODES, "the checklist mode has a wire spelling of its own").toContain("advanced");
    expect(RIDER_MODES.indexOf("advanced"), "Advanced access sits between Control and Full access").toBe(
      RIDER_MODES.indexOf("full-access") - 1,
    );
    expect(RIDER_VERB_MODE_WIRE.advanced).toBe("advanced");
  });

  it("names the capabilities a companion reports its ticks and its grants in", () => {
    // These ride in `caps` for the same reason the mode does: the connect frame
    // is closed to extra fields, so a field named for them cannot exist.
    expect(RIDER_FILES_CAP_PREFIX).toBe("rider.files:");
    expect(RIDER_TOOL_CAP_PREFIX).toBe("rider.tool:");
    expect([...RIDER_TOOLS]).toEqual(["screen", "act", "shell", "files"]);
    expect([...RIDER_FILE_ACCESS]).toEqual(["r", "rw"]);
  });

  it("is the source the node command constants read from", () => {
    expect([...NODE_SHELL_COMMANDS]).toEqual([...RIDER_VERBS_BY_MODE.fullAccess]);
    expect([...NODE_OBSERVE_COMMANDS]).toEqual([...RIDER_VERBS_BY_MODE.observe]);
    expect(RIDER_VERBS_BY_MODE.fullAccess).toContain(NODE_SHELL_RUN_COMMAND);
    expect(RIDER_VERBS_BY_MODE.fullAccess).toContain(NODE_SHELL_CLOSE_COMMAND);
  });
});

describe(GATE_CONNECT, () => {
  it("accepts the connect frame the Rider core builds", () => {
    const ok = validateConnectParams(connectParamsFromRiderCore());
    expect(validateConnectParams.errors ?? [], `${GATE_CONNECT}: the companion's connect frame must validate`).toEqual(
      [],
    );
    expect(ok, `${GATE_CONNECT}: the companion's connect frame must validate`).toBe(true);
  });

  it("knows the client id, mode and role a companion declares", () => {
    expect(RIDER_CLIENT.id, `${GATE_CONNECT}: client id`).toBe(GATEWAY_CLIENT_IDS.NODE_HOST);
    expect(RIDER_CLIENT.mode, `${GATE_CONNECT}: client mode`).toBe(GATEWAY_CLIENT_MODES.NODE);
    expect(parseGatewayRole(RIDER_CLIENT.role), `${GATE_CONNECT}: role`).toBe("node");
  });

  it("carries the caps and every verb without a schema field of their own", () => {
    // The frame is `additionalProperties: false`, which is why the mode rides
    // in `caps` rather than in a field named for it. A field invented for the
    // mode is refused here, and that refusal is the whole reason for the
    // capability prefix.
    for (const platform of DESKTOP_NODES) {
      const ok = validateConnectParams(
        connectParamsFromRiderCore({
          client: { ...connectParamsFromRiderCore().client, platform: platform.platform },
        }),
      );
      expect(ok, `${GATE_CONNECT}: ${platform.platform}`).toBe(true);
    }
    expect(
      validateConnectParams(connectParamsFromRiderCore({ riderMode: "full-access" })),
      `${GATE_CONNECT}: the frame is closed, so the mode must travel in caps`,
    ).toBe(false);
  });

  it("accepts an Advanced access frame with its ticks and its folder grants", () => {
    const ok = validateConnectParams(
      connectParamsFromRiderCore({
        caps: [
          `${RIDER_MODE_CAP_PREFIX}advanced`,
          `${RIDER_TOOL_CAP_PREFIX}screen`,
          `${RIDER_TOOL_CAP_PREFIX}act`,
          `${RIDER_TOOL_CAP_PREFIX}files`,
          `${RIDER_FILES_CAP_PREFIX}rw:Documents`,
          `${RIDER_FILES_CAP_PREFIX}r:Projects`,
        ],
      }),
    );
    expect(validateConnectParams.errors ?? [], `${GATE_CONNECT}: the checklist frame must validate`).toEqual([]);
    expect(ok, `${GATE_CONNECT}: the checklist frame must validate`).toBe(true);
  });
});

describe(GATE_ROLE, () => {
  it("lets a node call every method the companion needs", () => {
    for (const method of RIDER_GATEWAY_METHODS) {
      expect(
        isNodeRoleMethod(method) || isDualRoleMethod(method),
        `${GATE_ROLE}: ${method} is called by the companion but classified for neither role`,
      ).toBe(true);
      expect(isRoleAuthorizedForMethod("node", method), `${GATE_ROLE}: a node must be allowed ${method}`).toBe(true);
    }
  });

  it("does not hand a node the operator surface", () => {
    expect(
      isRoleAuthorizedForMethod("node", "agents.list"),
      `${GATE_ROLE}: agents.list is operator-only and must stay refused for a node`,
    ).toBe(false);
    for (const method of ["config.set", "session.list", "node.pair.approve"]) {
      expect(isRoleAuthorizedForMethod("node", method), `${GATE_ROLE}: ${method} is operator-only`).toBe(false);
    }
  });

  it("keeps the shared read shared", () => {
    // instance.overview is dual-role: the companion draws its Connections page
    // from it as a node, the web client draws the same header as an operator.
    // Making it node-only would take it away from the operator side.
    expect(isRoleAuthorizedForMethod("operator", "instance.overview"), `${GATE_ROLE}: instance.overview`).toBe(true);
    expect(isRoleAuthorizedForMethod("node", "instance.overview"), `${GATE_ROLE}: instance.overview`).toBe(true);
  });
});

describe(GATE_COMMANDS, () => {
  it("allowlists every Rider verb on every desktop platform", () => {
    for (const node of DESKTOP_NODES) {
      const allowlist = resolveNodeCommandAllowlist(EMPTY_CONFIG, node);
      for (const command of RIDER_VERBS) {
        expect(allowlist.has(command), `${GATE_COMMANDS}: ${command} on ${node.id} (${node.platform})`).toBe(true);
        expect(
          isNodeCommandAllowed({ command, declaredCommands: [...RIDER_VERBS], allowlist }),
          `${GATE_COMMANDS}: ${command} on ${node.id} (${node.platform})`,
        ).toEqual({ ok: true });
      }
    }
  });

  it("never allowlists a Rider verb for a phone or an unplaceable node", () => {
    for (const node of NOT_DESKTOP) {
      const allowlist = resolveNodeCommandAllowlist(EMPTY_CONFIG, {
        platform: node.platform,
        deviceFamily: node.deviceFamily,
      });
      for (const command of RIDER_VERBS) {
        expect(allowlist.has(command), `${GATE_COMMANDS}: ${command} must not reach ${node.id}`).toBe(false);
        expect(
          isNodeCommandAllowed({ command, declaredCommands: [...RIDER_VERBS], allowlist }),
          `${GATE_COMMANDS}: ${command} must not reach ${node.id}`,
        ).toEqual({ ok: false, reason: "command not allowlisted" });
      }
    }
  });

  it("still requires the node to have declared the verb", () => {
    // The allowlist says a platform MAY be sent a verb. What the node declared
    // in its connect frame says whether this node implements it.
    const allowlist = resolveNodeCommandAllowlist(EMPTY_CONFIG, DESKTOP_NODES[0]);
    expect(
      isNodeCommandAllowed({ command: NODE_SHELL_RUN_COMMAND, declaredCommands: ["system.run"], allowlist }),
      `${GATE_COMMANDS}: an undeclared verb is refused`,
    ).toEqual({ ok: false, reason: "command not declared by node" });
    expect(
      isNodeCommandAllowed({ command: NODE_SHELL_RUN_COMMAND, declaredCommands: [], allowlist }),
      `${GATE_COMMANDS}: a node that declared nothing is refused`,
    ).toEqual({ ok: false, reason: "node did not declare commands" });
  });

  it("admits the dangerous screen and camera verbs on desktops, where the companion's mode is the gate", () => {
    // The refusal that started this file: `node command not allowed:
    // "screen.record" is not in the allowlist for platform "win32"`. Operator
    // ruling of 2026-09-06: on a desktop computer every node tool is enabled at
    // the gateway and the person's own companion gates by mode, so the
    // dangerous verbs are admitted here and refused by the companion below
    // Control. Phones keep the opt-in.
    expect(RIDER_VERBS, `${GATE_COMMANDS}: screen.record is not yet a contract verb`).not.toContain("screen.record");
    for (const node of DESKTOP_NODES) {
      const allowlist = resolveNodeCommandAllowlist(EMPTY_CONFIG, node);
      for (const verb of ["screen.record", "camera.snap", "camera.clip"]) {
        expect(allowlist.has(verb), `${GATE_COMMANDS}: ${verb} on ${node.id}`).toBe(true);
      }
    }
    const phone = resolveNodeCommandAllowlist(EMPTY_CONFIG, { platform: "ios 26.0", deviceFamily: "iPhone" });
    expect(phone.has("screen.record"), `${GATE_COMMANDS}: phones still need the opt-in`).toBe(false);
  });

  it("allowlists the Files verbs on every desktop and on no phone", () => {
    // The same loops above already cover these, because `RIDER_VERBS` carries
    // them; this one names them, so the day a Files verb is dropped from the
    // contract the failure says `fs.read on windows` rather than a count.
    for (const node of DESKTOP_NODES) {
      const allowlist = resolveNodeCommandAllowlist(EMPTY_CONFIG, node);
      for (const verb of RIDER_VERBS_BY_MODE.advanced) {
        expect(allowlist.has(verb), `${GATE_COMMANDS}: ${verb} on ${node.id} (${node.platform})`).toBe(true);
      }
    }
    for (const node of NOT_DESKTOP) {
      const allowlist = resolveNodeCommandAllowlist(EMPTY_CONFIG, {
        platform: node.platform,
        deviceFamily: node.deviceFamily,
      });
      for (const verb of RIDER_VERBS_BY_MODE.advanced) {
        expect(allowlist.has(verb), `${GATE_COMMANDS}: ${verb} must not reach ${node.id}`).toBe(false);
      }
    }
  });

  it("lets an operator deny a Rider verb outright", () => {
    const denied = resolveNodeCommandAllowlist(
      { gateway: { nodes: { denyCommands: [NODE_SHELL_RUN_COMMAND] } } } as EasyConfig,
      DESKTOP_NODES[0],
    );
    expect(denied.has(NODE_SHELL_RUN_COMMAND), `${GATE_COMMANDS}: denyCommands wins`).toBe(false);
    expect(denied.has(NODE_SHELL_CLOSE_COMMAND), `${GATE_COMMANDS}: only the denied verb goes`).toBe(true);
  });
});

describe(GATE_HOST, () => {
  it("routes an explicit host=node to the computer under the default policy", () => {
    expect(RIDER_DEFAULT_NODE_HOST_POLICY, `${GATE_HOST}: tools.exec.nodeHost defaults to allow`).toBe("allow");
    for (const configuredHost of ["sandbox", "gateway", "node"] as const) {
      for (const sandboxRuntimeAvailable of [true, false]) {
        expect(
          resolveExecHostRouting({
            requestedHost: "node",
            configuredHost,
            configuredHostIsExplicit: true,
            sandboxRuntimeAvailable,
            nodeHostPolicy: RIDER_DEFAULT_NODE_HOST_POLICY,
          }),
          `${GATE_HOST}: host=node with tools.exec.host=${configuredHost}`,
        ).toEqual({ kind: "run", host: "node" });
      }
    }
  });

  it("refuses host=node under a deny policy, naming its own key", () => {
    const decision = resolveExecHostRouting({
      requestedHost: "node",
      configuredHost: "sandbox",
      configuredHostIsExplicit: true,
      sandboxRuntimeAvailable: true,
      nodeHostPolicy: "deny",
    });
    expect(decision.kind, `${GATE_HOST}: deny refuses`).toBe("refuse");
    if (decision.kind !== "refuse") {
      return;
    }
    expect(decision.refusal.code).toBe("host_not_allowed");
    expect(decision.refusal.message, `${GATE_HOST}: the refusal must name tools.exec.nodeHost`).toContain(
      "tools.exec.nodeHost",
    );
    // Never tools.exec.host="node": that would move every command onto the
    // user's computer to allow the one that asked for it.
    expect(decision.refusal.message).not.toContain('tools.exec.host="node"');
  });
});

describe(GATE_VAULT, () => {
  const riderNode = (caps: string[]): NodeListNode => ({
    nodeId: "n-1",
    displayName: "Frank's PC",
    platform: RIDER_DESKTOP_PLATFORM_WIRE_NAMES.windows,
    deviceFamily: "desktop",
    caps,
    commands: [...RIDER_VERBS],
  });

  it("reads the capability the companion declares", () => {
    expect(
      declaresVaultSubstitute(riderNode([RIDER_VAULT_SUBSTITUTE_CAP, `${RIDER_MODE_CAP_PREFIX}full-access`])),
      `${GATE_VAULT}: a companion declaring ${RIDER_VAULT_SUBSTITUTE_CAP} is admitted`,
    ).toBe(true);
    expect(
      declaresVaultSubstitute(riderNode([`${RIDER_MODE_CAP_PREFIX}full-access`])),
      `${GATE_VAULT}: a node without the capability is refused`,
    ).toBe(false);
  });

  it("refuses a reference bound for a node that cannot substitute it", async () => {
    await expect(
      prepareNodeShellSecrets({
        node: riderNode([`${RIDER_MODE_CAP_PREFIX}full-access`]),
        command: "curl -H 'Authorization: Bearer vault:{k1}' https://api.example.com/me",
        agentId: "agent-1",
        workspaceRoot: "/tmp/rider-contract",
      }),
      `${GATE_VAULT}: a placeholder must never reach a computer that cannot resolve it`,
    ).rejects.toThrow(/does not offer Vault substitution/);
  });

  it("admits a node that declares the capability", async () => {
    // The control for the refusal above: the same call on a node WITH the
    // capability gets past this gate and fails at the next one (the agent
    // identity the Vault use is bound to), so the refusal is the capability
    // check and not the fixture.
    await expect(
      prepareNodeShellSecrets({
        node: riderNode([RIDER_VAULT_SUBSTITUTE_CAP, `${RIDER_MODE_CAP_PREFIX}full-access`]),
        command: "curl -H 'Authorization: Bearer vault:{k1}' https://api.example.com/me",
        workspaceRoot: "/tmp/rider-contract",
      }),
      `${GATE_VAULT}: the capability must admit the node`,
    ).rejects.toThrow(/agent runtime identity/);
  });

  it("does nothing at all when the command holds no reference", async () => {
    await expect(
      prepareNodeShellSecrets({
        node: riderNode([`${RIDER_MODE_CAP_PREFIX}full-access`]),
        command: "Get-ChildItem",
        workspaceRoot: "/tmp/rider-contract",
      }),
      `${GATE_VAULT}: no reference, no Vault work`,
    ).resolves.toBeNull();
  });
});
