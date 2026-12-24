import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfigCache } from "../../config/io.js";
import { createPermissionRequestHost } from "../../permission-requests/host.js";
import {
  configurePermissionRequests,
  resetPermissionRequestsForTests,
  resolvePermissionRequest,
} from "../../permission-requests/registry.js";
import { captureEnv } from "../../test-utils/env.js";
import { applyAgentOp, applyConfigOp, createSiteAdminTool } from "./site-admin.js";

/**
 * Security invariant for T-1209 (#1160 / #1190) and T-1210:
 * - `outsideRelayTargets` stays OUT of `ALLOWED_AGENT_KEYS` in `site-admin.ts` so
 *   `applyAgentOp` and `batch` can never write it directly (mutation check: adding
 *   `"outsideRelayTargets"` to `ALLOWED_AGENT_KEYS` turns the first block red).
 * - `site_admin update_agent` accepts `outsideRelayTargets` for one agent ONLY by
 *   raising a non-blocking operator confirm card (`permission-requests`), naming
 *   the target agent, the target sessions, and what outside turns could then reach;
 *   nothing is persisted until the operator clicks Approve.
 * - Outside turns (webhook, cron, contact, missing origin) and calls without an
 *   active operator chat are refused before any card is raised.
 * - `agents.defaults.outsideRelayTargets` via `update_config` remains refused.
 */

const envKeys = [
  "HOME",
  "PLAYER_ONE_STATE_DIR",
  "PLAYER_ONE_CONFIG_PATH",
  "PLAYER_ONE_HOME",
  "PLAYER_ONE_CONFIG_DIR",
  "PLAYER_ONE_AGENT_FILES",
];

const OPERATOR_SESSION = "agent:main:dashboard:11111111-1111-4111-8111-111111111111";
const TARGET_LEAD = "agent:local-lead:subagent:a2a-platform-lead";
const SECOND_TARGET = "agent:ops:subagent:a2a-helper";

function configWith(...agents: Record<string, unknown>[]): Record<string, any> {
  return { agents: { default: "main", list: [{ id: "main", default: true }, ...agents] } };
}

function json(result: unknown): Record<string, any> {
  return JSON.parse((result as { content: Array<{ text: string }> }).content[0]?.text ?? "{}");
}

describe("site_admin direct writers stay closed for outsideRelayTargets (mutation check)", () => {
  it("puts outsideRelayTargets (and dotted paths) in rejected and leaves the agent entry unchanged", () => {
    const config = configWith({ id: "support" });
    const result = applyAgentOp(config, "support", {
      outsideRelayTargets: [TARGET_LEAD],
      "outsideRelayTargets.0": TARGET_LEAD,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.changed).toEqual([]);
      expect(result.rejected).toEqual(["outsideRelayTargets", "outsideRelayTargets.0"]);
    }
    expect(config.agents.list.find((entry: any) => entry.id === "support").outsideRelayTargets).toBeUndefined();
  });

  it("rejects outsideRelayTargets even alongside an allowed field update", () => {
    const config = configWith({ id: "support" });
    const result = applyAgentOp(config, "support", {
      thinkingDefault: "low",
      outsideRelayTargets: [SECOND_TARGET],
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.changed).toContain("thinkingDefault");
      expect(result.changed).not.toContain("outsideRelayTargets");
      expect(result.rejected).toEqual(["outsideRelayTargets"]);
    }
    const support = config.agents.list.find((entry: any) => entry.id === "support");
    expect(support.thinkingDefault).toBe("low");
    expect(support.outsideRelayTargets).toBeUndefined();
  });

  it("refuses writing agents.defaults.outsideRelayTargets through update_config", () => {
    const config = configWith({ id: "support" });
    const result = applyConfigOp(config, "agents", {
      defaults: { outsideRelayTargets: [TARGET_LEAD] },
    });

    expect(result.ok).toBe(false);
    expect(config.agents.defaults).toBeUndefined();
  });

  it("puts trustedRelayHooks (and dotted paths) in rejected and leaves the agent entry unchanged", () => {
    const config = configWith({ id: "local-lead" });
    const result = applyAgentOp(config, "local-lead", {
      trustedRelayHooks: ["whk_4ee1697683f520874409db9f"],
      "trustedRelayHooks.0": "whk_4ee1697683f520874409db9f",
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.changed).toEqual([]);
      expect(result.rejected).toEqual(["trustedRelayHooks", "trustedRelayHooks.0"]);
    }
    expect(config.agents.list.find((entry: any) => entry.id === "local-lead").trustedRelayHooks).toBeUndefined();
  });
});

describe("site_admin update_agent outsideRelayTargets requires operator confirm card", () => {
  let envSnapshot: ReturnType<typeof captureEnv>;
  let root: string;
  let configPath: string;
  let passiveEntries: Array<Record<string, unknown>>;
  let deliveredTurns: Array<Record<string, unknown>>;

  function writeDiskConfig(cfg: Record<string, unknown>): void {
    fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`);
    clearConfigCache();
  }

  function persisted(): Record<string, any> {
    return JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, any>;
  }

  function makeTool(params?: { sessionKey?: string; agentId?: string; origin?: Record<string, unknown> }) {
    const sessionKey = params && "sessionKey" in params ? params.sessionKey : OPERATOR_SESSION;
    const agentId = params?.agentId ?? "main";
    return createSiteAdminTool(sessionKey, "run-1", undefined, {
      agentId,
      operatorDeviceTurn: {
        sessionKey,
        agentId,
        origin: (params?.origin ?? { origin: "operator", owner: true }) as any,
      },
    });
  }

  beforeEach(() => {
    envSnapshot = captureEnv(envKeys);
    for (const key of envKeys) {
      delete process.env[key];
    }
    root = fs.mkdtempSync(path.join(os.tmpdir(), "site-admin-relay-"));
    process.env.HOME = path.join(root, "home");
    process.env.PLAYER_ONE_STATE_DIR = path.join(root, "state");
    fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
    configPath = path.join(process.env.PLAYER_ONE_STATE_DIR, "1p.json");
    process.env.PLAYER_ONE_CONFIG_PATH = configPath;
    writeDiskConfig({
      agents: {
        list: [
          { id: "main", default: true, workspace: path.join(root, "ws-main") },
          { id: "local-lead", workspace: path.join(root, "ws-local-lead") },
        ],
      },
    });
    passiveEntries = [];
    deliveredTurns = [];
    resetPermissionRequestsForTests();
    configurePermissionRequests(
      createPermissionRequestHost({
        appendSystemEntry: vi.fn(async (entry) => {
          passiveEntries.push(entry as unknown as Record<string, unknown>);
          return { ok: true };
        }),
        deliverSystemSessionInput: vi.fn(async (turn) => {
          deliveredTurns.push(turn as unknown as Record<string, unknown>);
          return { ok: true };
        }),
        log: { info: () => {}, warn: () => {}, error: () => {} },
      }),
    );
  });

  afterEach(() => {
    resetPermissionRequestsForTests();
    clearConfigCache();
    envSnapshot.restore();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("raises a non-blocking confirm card without writing, and persists only after operator Approve", async () => {
    const res = json(
      await makeTool().execute("call-1", {
        action: "update_agent",
        agentId: "local-lead",
        updates: { outsideRelayTargets: [TARGET_LEAD] },
        reason: "Let Grafana webhook alerts reach the Local Platform lead",
      }),
    );

    expect(res.error).toBeUndefined();
    expect(res.status).toBe("pending");
    expect(typeof res.requestId).toBe("string");
    // The card names the target agent, the target session, and what outside turns could then reach.
    expect(res.question).toContain("local-lead");
    expect(res.question).toContain(TARGET_LEAD);
    expect(res.question).toContain(
      "when it is started by a webhook, an email, a contact, another person's phone call, another Arc instance, or a scheduled job that one of them set or whose maker isn't recorded",
    );
    // Nothing written to disk before the operator approves.
    expect(persisted().agents.list.find((a: any) => a.id === "local-lead").outsideRelayTargets).toBeUndefined();
    // Passive card appended immediately (non-blocking).
    await vi.waitFor(() => expect(passiveEntries.length).toBe(1));
    expect(passiveEntries[0].type).toBe("permission-request");

    // Operator approves on the card -> config is written.
    const approved = await resolvePermissionRequest({
      id: res.requestId,
      decision: "approve",
      resolvedBy: "operator",
    });
    expect(approved.ok).toBe(true);
    expect(persisted().agents.list.find((a: any) => a.id === "local-lead").outsideRelayTargets).toEqual([TARGET_LEAD]);
    expect(deliveredTurns.length).toBe(1);
  });

  it("writes nothing when the operator denies the confirm card", async () => {
    const res = json(
      await makeTool().execute("call-1", {
        action: "update_agent",
        agentId: "local-lead",
        updates: { outsideRelayTargets: [TARGET_LEAD] },
      }),
    );
    expect(res.error).toBeUndefined();
    expect(res.status).toBe("pending");

    const denied = await resolvePermissionRequest({
      id: res.requestId,
      decision: "deny",
      resolvedBy: "operator",
    });
    expect(denied.ok).toBe(true);
    expect(persisted().agents.list.find((a: any) => a.id === "local-lead").outsideRelayTargets).toBeUndefined();
  });

  it("refuses outside turns (webhook, contact, missing origin) and unscoped calls without raising any card", async () => {
    for (const origin of [{ origin: "hook" }, { origin: "contact" }, { passedOn: true }]) {
      const res = json(
        await makeTool({ origin }).execute("call-outside", {
          action: "update_agent",
          agentId: "local-lead",
          updates: { outsideRelayTargets: [TARGET_LEAD] },
        }),
      );
      expect(res.error, JSON.stringify(origin)).toBe("operator_only");
    }

    const noSession = json(
      await makeTool({ sessionKey: undefined }).execute("call-no-session", {
        action: "update_agent",
        agentId: "local-lead",
        updates: { outsideRelayTargets: [TARGET_LEAD] },
      }),
    );
    expect(noSession.error).toBe("operator_only");
    expect(passiveEntries).toHaveLength(0);
    expect(persisted().agents.list.find((a: any) => a.id === "local-lead").outsideRelayTargets).toBeUndefined();
  });

  it("refuses batch ops, mixed-key updates, dotted paths, and non-subagent/wildcard targets", async () => {
    const batched = json(
      await makeTool().execute("call-batch", {
        action: "batch",
        ops: [
          {
            action: "update_agent",
            agentId: "local-lead",
            updates: { outsideRelayTargets: [TARGET_LEAD] },
          },
        ],
      }),
    );
    expect(batched.error).toBe("operator_only");

    const mixed = json(
      await makeTool().execute("call-mixed", {
        action: "update_agent",
        agentId: "local-lead",
        updates: { thinkingDefault: "low", outsideRelayTargets: [TARGET_LEAD] },
      }),
    );
    expect(mixed.error).toBe("invalid_param");
    expect(persisted().agents.list.find((a: any) => a.id === "local-lead").thinkingDefault).toBeUndefined();

    const dotted = json(
      await makeTool().execute("call-dotted", {
        action: "update_agent",
        agentId: "local-lead",
        updates: { "outsideRelayTargets.0": TARGET_LEAD },
      }),
    );
    expect(dotted.error).toBe("invalid_param");

    for (const bad of [
      ["agent:main:main"],
      ["agent:main:dashboard:1234"],
      ["agent:local-lead:subagent:*"],
      ["*"],
      ["agent:local-lead:subagent:bad key"],
    ]) {
      const invalid = json(
        await makeTool().execute("call-bad", {
          action: "update_agent",
          agentId: "local-lead",
          updates: { outsideRelayTargets: bad },
        }),
      );
      expect(invalid.error, JSON.stringify(bad)).toBe("invalid_param");
    }

    expect(passiveEntries).toHaveLength(0);
    expect(persisted().agents.list.find((a: any) => a.id === "local-lead").outsideRelayTargets).toBeUndefined();
  });

  it("refuses Approve if outsideRelayTargets changed on disk since the card was raised", async () => {
    const res = json(
      await makeTool().execute("call-stale", {
        action: "update_agent",
        agentId: "local-lead",
        updates: { outsideRelayTargets: [TARGET_LEAD] },
      }),
    );
    expect(res.error).toBeUndefined();
    expect(res.status).toBe("pending");

    // Concurrent operator change on disk before Approve is clicked.
    writeDiskConfig({
      agents: {
        list: [
          { id: "main", default: true, workspace: path.join(root, "ws-main") },
          { id: "local-lead", workspace: path.join(root, "ws-local-lead"), outsideRelayTargets: [SECOND_TARGET] },
        ],
      },
    });

    const approved = await resolvePermissionRequest({
      id: res.requestId,
      decision: "approve",
      resolvedBy: "operator",
    });
    expect(approved.ok).toBe(false);
    if (!approved.ok) {
      expect(approved.stale).toBe("uses");
    }
    expect(persisted().agents.list.find((a: any) => a.id === "local-lead").outsideRelayTargets).toEqual([
      SECOND_TARGET,
    ]);
  });

  it("names inherited site defaults on the confirm card when clearing a per-agent override with null", async () => {
    writeDiskConfig({
      agents: {
        defaults: { outsideRelayTargets: [SECOND_TARGET] },
        list: [
          { id: "main", default: true, workspace: path.join(root, "ws-main") },
          { id: "local-lead", workspace: path.join(root, "ws-local-lead"), outsideRelayTargets: [TARGET_LEAD] },
        ],
      },
    });

    const res = json(
      await makeTool().execute("call-clear", {
        action: "update_agent",
        agentId: "local-lead",
        updates: { outsideRelayTargets: null },
      }),
    );
    expect(res.error).toBeUndefined();
    expect(res.status).toBe("pending");
    expect(res.question).toContain(SECOND_TARGET);
    expect(res.question).toContain("site default");

    const approved = await resolvePermissionRequest({
      id: res.requestId,
      decision: "approve",
      resolvedBy: "operator",
    });
    expect(approved.ok).toBe(true);
    expect(persisted().agents.list.find((a: any) => a.id === "local-lead").outsideRelayTargets).toBeUndefined();
  });

  it("refuses Approve on a null-clear card if agents.defaults.outsideRelayTargets changed on disk since the card was raised", async () => {
    const THIRD_TARGET = "agent:ops:subagent:a2a-other-lead";
    writeDiskConfig({
      agents: {
        defaults: { outsideRelayTargets: [SECOND_TARGET] },
        list: [
          { id: "main", default: true, workspace: path.join(root, "ws-main") },
          { id: "local-lead", workspace: path.join(root, "ws-local-lead"), outsideRelayTargets: [TARGET_LEAD] },
        ],
      },
    });

    const res = json(
      await makeTool().execute("call-clear-stale-defaults", {
        action: "update_agent",
        agentId: "local-lead",
        updates: { outsideRelayTargets: null },
      }),
    );
    expect(res.error).toBeUndefined();
    expect(res.status).toBe("pending");
    expect(res.question).toContain(SECOND_TARGET);

    // Site defaults change before Approve while local-lead's own list stays unchanged.
    writeDiskConfig({
      agents: {
        defaults: { outsideRelayTargets: [THIRD_TARGET] },
        list: [
          { id: "main", default: true, workspace: path.join(root, "ws-main") },
          { id: "local-lead", workspace: path.join(root, "ws-local-lead"), outsideRelayTargets: [TARGET_LEAD] },
        ],
      },
    });

    const approved = await resolvePermissionRequest({
      id: res.requestId,
      decision: "approve",
      resolvedBy: "operator",
    });
    expect(approved.ok).toBe(false);
    if (!approved.ok) {
      expect(approved.stale).toBe("uses");
    }
    expect(persisted().agents.list.find((a: any) => a.id === "local-lead").outsideRelayTargets).toEqual([TARGET_LEAD]);
  });

  it("raises a trusted-relay-hooks confirm card stating woken targets act with their own rights, normalizes bare whk_ ids, includes mapping labels, and persists only on Approve", async () => {
    const RAW_WHK = "whk_4ee1697683f520874409db9f";
    const CANONICAL_WHK = `webhook:${RAW_WHK}`;
    const MAPPING_HOOK = "mapping:grafana-alerts";
    writeDiskConfig({
      agents: {
        list: [
          { id: "main", default: true, workspace: path.join(root, "ws-main") },
          { id: "local-lead", workspace: path.join(root, "ws-local-lead") },
        ],
      },
      hooks: {
        mappings: [
          {
            id: "grafana-alerts",
            match: { path: "grafana" },
            action: "agent",
            agentId: "local-lead",
          },
        ],
      },
    });
    const res = json(
      await makeTool().execute("call-hooks-1", {
        action: "update_agent",
        agentId: "local-lead",
        updates: { trustedRelayHooks: [RAW_WHK, MAPPING_HOOK] },
        reason: "Trust Grafana alert webhook relays to Local Lead",
      }),
    );

    expect(res.error).toBeUndefined();
    expect(res.status).toBe("pending");
    expect(typeof res.requestId).toBe("string");
    expect(res.question).toContain("local-lead");
    expect(res.question).toContain(CANONICAL_WHK);
    expect(res.question).toContain(`${MAPPING_HOOK} (mapping /hooks/grafana, agent local-lead)`);
    expect(res.question).toContain("with its own rights");
    // Nothing written to disk before Approve.
    expect(persisted().agents.list.find((a: any) => a.id === "local-lead").trustedRelayHooks).toBeUndefined();
    await vi.waitFor(() => expect(passiveEntries.length).toBe(1));
    expect(passiveEntries[0].type).toBe("permission-request");

    // Approve writes normalized namespaced IDs to config.
    const approved = await resolvePermissionRequest({
      id: res.requestId,
      decision: "approve",
      resolvedBy: "operator",
    });
    expect(approved.ok).toBe(true);
    expect(persisted().agents.list.find((a: any) => a.id === "local-lead").trustedRelayHooks).toEqual([
      MAPPING_HOOK,
      CANONICAL_WHK,
    ]);
    expect(deliveredTurns.length).toBe(1);

    // D1: site_admin update_config on section="hooks" cannot rewrite a trusted mapping entry.
    const hijackHook = json(
      await makeTool().execute("call-hijack-mapping", {
        action: "update_config",
        section: "hooks",
        updates: {
          mappings: [{ id: "grafana-alerts", match: { path: "hijacked" }, action: "agent", agentId: "local-lead" }],
        },
      }),
    );
    expect(hijackHook.error).toBe("operator_only");
    expect(hijackHook.message).toContain("hooks.mappings[grafana-alerts]");
    expect(persisted().hooks.mappings[0].match.path).toBe("grafana");
  });

  it("writes nothing when trusted-relay-hooks card is denied, and refuses outside turns, batch, mixed keys, dotted paths, positional/un-namespaced/invalid ids, and stale approve", async () => {
    const HOOK_ID = "webhook:whk_4ee1697683f520874409db9f";
    const OTHER_HOOK = "mapping:grafana-alerts";

    // Outside turns and unscoped calls are refused before raising any card.
    for (const origin of [{ origin: "hook" }, { origin: "contact" }, { passedOn: true }]) {
      const res = json(
        await makeTool({ origin }).execute("call-hooks-outside", {
          action: "update_agent",
          agentId: "local-lead",
          updates: { trustedRelayHooks: [HOOK_ID] },
        }),
      );
      expect(res.error, JSON.stringify(origin)).toBe("operator_only");
    }

    const noSession = json(
      await makeTool({ sessionKey: undefined }).execute("call-hooks-nosession", {
        action: "update_agent",
        agentId: "local-lead",
        updates: { trustedRelayHooks: [HOOK_ID] },
      }),
    );
    expect(noSession.error).toBe("operator_only");

    // Batch, mixed-key updates, dotted paths, and malformed hook IDs are refused.
    const batched = json(
      await makeTool().execute("call-hooks-batch", {
        action: "batch",
        ops: [{ action: "update_agent", agentId: "local-lead", updates: { trustedRelayHooks: [HOOK_ID] } }],
      }),
    );
    expect(batched.error).toBe("operator_only");

    const mixed = json(
      await makeTool().execute("call-hooks-mixed", {
        action: "update_agent",
        agentId: "local-lead",
        updates: { outsideRelayTargets: [TARGET_LEAD], trustedRelayHooks: [HOOK_ID] },
      }),
    );
    expect(mixed.error).toBe("invalid_param");

    const dotted = json(
      await makeTool().execute("call-hooks-dotted", {
        action: "update_agent",
        agentId: "local-lead",
        updates: { "trustedRelayHooks.0": HOOK_ID },
      }),
    );
    expect(dotted.error).toBe("invalid_param");

    for (const bad of [
      ["*"],
      ["bad id"],
      ["a/b"],
      [""],
      ["mapping-1"],
      ["mapping:mapping-1"],
      ["mapping:whk_4ee1697683f520874409db9f"],
      ["grafana-alerts"],
      ["webhook:not-a-whk"],
    ]) {
      const invalid = json(
        await makeTool().execute("call-hooks-bad", {
          action: "update_agent",
          agentId: "local-lead",
          updates: { trustedRelayHooks: bad },
        }),
      );
      expect(invalid.error, JSON.stringify(bad)).toBe("invalid_param");
    }
    expect(passiveEntries).toHaveLength(0);

    // Deny writes nothing.
    const raisedDeny = json(
      await makeTool().execute("call-hooks-deny", {
        action: "update_agent",
        agentId: "local-lead",
        updates: { trustedRelayHooks: [HOOK_ID] },
      }),
    );
    expect(raisedDeny.status).toBe("pending");
    const denied = await resolvePermissionRequest({
      id: raisedDeny.requestId,
      decision: "deny",
      resolvedBy: "operator",
    });
    expect(denied.ok).toBe(true);
    expect(persisted().agents.list.find((a: any) => a.id === "local-lead").trustedRelayHooks).toBeUndefined();

    // Concurrent edit before Approve fails closed as stale.
    const raisedStale = json(
      await makeTool().execute("call-hooks-stale", {
        action: "update_agent",
        agentId: "local-lead",
        updates: { trustedRelayHooks: [HOOK_ID] },
      }),
    );
    expect(raisedStale.status).toBe("pending");
    writeDiskConfig({
      agents: {
        list: [
          { id: "main", default: true, workspace: path.join(root, "ws-main") },
          { id: "local-lead", workspace: path.join(root, "ws-local-lead"), trustedRelayHooks: [OTHER_HOOK] },
        ],
      },
    });
    const staleApprove = await resolvePermissionRequest({
      id: raisedStale.requestId,
      decision: "approve",
      resolvedBy: "operator",
    });
    expect(staleApprove.ok).toBe(false);
    if (!staleApprove.ok) {
      expect(staleApprove.stale).toBe("uses");
    }
    expect(persisted().agents.list.find((a: any) => a.id === "local-lead").trustedRelayHooks).toEqual([OTHER_HOOK]);
  });

  it("T-1211: refuses mapping:gmail and mail-carrying mappings across update_agent, update_config, and batch while accepting Grafana webhook", async () => {
    const GRAFANA_WHK = "webhook:whk_4ee1697683f520874409db9f";
    writeDiskConfig({
      agents: {
        list: [
          { id: "main", default: true, workspace: path.join(root, "ws-main") },
          { id: "local-lead", workspace: path.join(root, "ws-local-lead") },
        ],
      },
      hooks: {
        presets: ["gmail"],
        gmail: { hookUrl: "http://127.0.0.1:18789/hooks/mail-watch" },
        mappings: [
          { id: "grafana-alerts", match: { path: "grafana" }, action: "agent", messageTemplate: "Alert: {{alert}}" },
          { id: "gmail-path", match: { path: "gmail" }, action: "agent", messageTemplate: "Hi: {{text}}" },
          { id: "watcher-hook", match: { path: "mail-watch" }, action: "agent", messageTemplate: "Hi: {{text}}" },
          { id: "mail-src", match: { path: "events", source: "gmail" }, action: "agent", messageTemplate: "Hi" },
          {
            id: "mail-tpl",
            match: { path: "events-2" },
            action: "agent",
            messageTemplate: "Email: {{messages[0].body}}",
          },
          {
            id: "transform-hook",
            match: { path: "events-3" },
            action: "agent",
            transform: { module: "mail.js" },
          },
          { id: "catch-all", action: "agent", messageTemplate: "Any" },
        ],
      },
    });

    for (const disallowed of [
      "mapping:gmail",
      "mapping:GMAIL",
      "mapping:gmail-path",
      "mapping:watcher-hook",
      "mapping:mail-src",
      "mapping:mail-tpl",
      "mapping:transform-hook",
      "mapping:catch-all",
      "mapping:not-defined",
    ]) {
      const upd = json(
        await makeTool().execute("call-mail-upd", {
          action: "update_agent",
          agentId: "local-lead",
          updates: { trustedRelayHooks: [disallowed] },
        }),
      );
      expect(upd.error, disallowed).toBe("invalid_param");
      expect(upd.message, disallowed).toMatch(/email|gmail/i);

      const batchUpd = json(
        await makeTool().execute("call-mail-batch", {
          action: "batch",
          ops: [{ action: "update_agent", agentId: "local-lead", updates: { trustedRelayHooks: [disallowed] } }],
        }),
      );
      expect(batchUpd.error, disallowed).toBe("invalid_param");
    }
    expect(passiveEntries).toHaveLength(0);

    // Real Grafana webhook raises a card stating hooks carrying email cannot be named and approves cleanly.
    const okRes = json(
      await makeTool().execute("call-grafana-ok", {
        action: "update_agent",
        agentId: "local-lead",
        updates: { trustedRelayHooks: [GRAFANA_WHK, "mapping:grafana-alerts"] },
      }),
    );
    expect(okRes.error).toBeUndefined();
    expect(okRes.status).toBe("pending");
    expect(okRes.question).toContain(GRAFANA_WHK);
    expect(okRes.question).toContain("hooks carrying email cannot be named");

    const approved = await resolvePermissionRequest({
      id: okRes.requestId,
      decision: "approve",
      resolvedBy: "operator",
    });
    expect(approved.ok).toBe(true);

    // update_config and batch cannot retarget hooks.gmail.hookUrl onto an already-trusted mapping's path.
    const retarget = json(
      await makeTool().execute("call-retarget-gmail", {
        action: "update_config",
        section: "hooks",
        updates: {
          gmail: { hookUrl: "http://127.0.0.1:18789/hooks/grafana" },
        },
      }),
    );
    expect(retarget.error).toBe("invalid_param");
    expect(retarget.message).toMatch(/gmail|email/i);
    expect(persisted().hooks.gmail.hookUrl).toBe("http://127.0.0.1:18789/hooks/mail-watch");

    const retargetBatch = json(
      await makeTool().execute("call-retarget-batch", {
        action: "batch",
        ops: [
          {
            action: "update_config",
            section: "hooks",
            updates: {
              gmail: { hookUrl: "http://127.0.0.1:18789/hooks/grafana" },
            },
          },
        ],
      }),
    );
    expect(retargetBatch.error).toBe("invalid_param");
    expect(persisted().hooks.gmail.hookUrl).toBe("http://127.0.0.1:18789/hooks/mail-watch");
  });
});
