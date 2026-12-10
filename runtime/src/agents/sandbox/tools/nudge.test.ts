/**
 * Tests for `sandbox_nudge` (T-1210):
 * - main nudges a sandboxed agent's existing peer session (Nina) -> enqueues one
 *   delivered turn with `localAuthor: { kind: "owner" }`, no `origin: "operator"`,
 *   and `deliver: true` on Nina's Telegram route;
 * - a non-owner agent or a contact/outside turn on main is refused;
 * - a target with no existing peer session (or non-peer session / non-jailed agent)
 *   is refused;
 * - the sandboxed agent's tools stay strictly pinned to `SANDBOX_BUILTINS` in the
 *   nudged turn (no outbound tool, no `sandbox_nudge`, no `timer`).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../../../a2a/a2a.test-helpers.js";
import type { PlayerOneConfig } from "../../../config/config.js";
import { resolveStorePath, saveSessionStore } from "../../../config/sessions.js";
import {
  createGatewayBoundSessionInputRuntime,
  deliverSandboxOwnerNudgeSessionInput,
  SANDBOX_OWNER_NUDGE_PROVENANCE,
} from "../../../gateway/session-input-runtime.js";
import { getPlayerOneDb } from "../../../player-one-db/database.js";
import { closeOrchestrationDb } from "../../../player-one-db/orchestration-store.js";
import { resolveTurnOrigin } from "../../../sessions/message-origin.js";
import { userSpeakerKind, userSpeakerLabel } from "../../../sessions/message-speaker.js";
import { createPlayerOneCodingTools } from "../../pi-tools.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../../policy/local-resource-principal.js";
import { createGatewaySessionInputDeliveryService } from "../../session-input/gateway.js";
import { createSessionInputQueueStore } from "../../session-input/store.js";
import type { DeliverSessionInputParams } from "../../session-input/types.js";
import { SANDBOX_BUILTINS } from "../../tools/policy/agent-groups-access.js";
import { checkOutsideTurnToolCall, isToolAllowedOnOutsideTurn } from "../../tools/policy/outside-turn-gate.js";
import { resolveSandboxAgentTools } from "../../tools/policy/sandbox-agent-tools.js";
import { isWithinJailCeiling, RESERVED_SANDBOX_TOOL_NAMES } from "../jail-floor.js";
import { loadAgentOwnershipCache } from "../ownership.js";
import { createSandboxNudgeTool, SANDBOX_NUDGE_DESCRIPTION } from "./nudge.js";

const SANDBOX_AGENT = "local-dev-assistant";
const NINA_PEER_ID = "555000124";
const NINA_SESSION_KEY = `agent:${SANDBOX_AGENT}:telegram:local-sage:direct:${NINA_PEER_ID}`;

describe("sandbox_nudge (T-1210)", () => {
  let env: A2aTestEnvironment;
  let storeDir: string;
  let storeTemplate: string;
  let cfg: PlayerOneConfig;

  beforeEach(() => {
    env = createA2aTestEnvironment("sandbox-nudge-");
    storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-nudge-store-"));
    storeTemplate = path.join(storeDir, "agents", "{agentId}", "sessions", "sessions.json");
    env.writeAgentsConfig([
      { id: "main", default: true },
      { id: "worker" },
      { id: SANDBOX_AGENT, sandbox: { mode: "all" } },
    ]);
    invalidateAgentLocalResourcePrincipalCache();
    loadAgentOwnershipCache({});
    cfg = {
      session: { store: storeTemplate },
      agents: {
        list: [
          { id: "main", default: true },
          { id: "worker" },
          {
            id: SANDBOX_AGENT,
            sandbox: { mode: "all", scope: "agent", workspaceAccess: "rw" },
          },
        ],
      },
    } as unknown as PlayerOneConfig;
  });

  afterEach(() => {
    env.dispose();
    invalidateAgentLocalResourcePrincipalCache();
    fs.rmSync(storeDir, { recursive: true, force: true });
  });

  async function seedEvaPeerSession(sessionKey = NINA_SESSION_KEY) {
    const storePath = resolveStorePath(cfg.session?.store, { agentId: SANDBOX_AGENT });
    await saveSessionStore(storePath, {
      [sessionKey]: {
        sessionId: "nina-session-1",
        updatedAt: Date.now(),
        chatType: "direct",
        lastChannel: "telegram",
        lastTo: `telegram:${NINA_PEER_ID}`,
        lastAccountId: "local-sage",
        deliveryContext: {
          channel: "telegram",
          to: `telegram:${NINA_PEER_ID}`,
          accountId: "local-sage",
        },
      },
    });
  }

  it("main nudges Nina's existing session -> enqueues one delivered turn marked localAuthor:owner without origin:operator", async () => {
    await seedEvaPeerSession();

    const captured: DeliverSessionInputParams[] = [];
    const deliverWithOwnerTurnAuthorization = vi.fn();
    createGatewayBoundSessionInputRuntime({
      ensureTarget: async () => ({ sessionKey: NINA_SESSION_KEY, sessionId: "nina-session-1" }),
      cancel: async () => ({ cancelled: false }),
      deliveryStatus: () => ({ status: "missing" }),
      deliver: async (params) => {
        captured.push(params);
        return { deliveryId: "del-nina-1", status: "queued" };
      },
      deliverWithRunAuthority: vi.fn(),
      deliverWithModelOverrideAuthorization: vi.fn(),
      deliverWithOwnerTurnAuthorization,
    });

    const tool = createSandboxNudgeTool("main", cfg, {
      sessionKey: "agent:main:main",
      operatorDeviceTurn: { origin: { origin: "operator", passedOn: false } },
    });
    expect(tool.description).toBe(SANDBOX_NUDGE_DESCRIPTION);

    const result = await tool.execute("call-nina-1", {
      agentId: SANDBOX_AGENT,
      sessionKey: NINA_SESSION_KEY,
      instruction: "Tell Nina the new test build is ready and ask her to try login.",
    });

    expect(result.details).toMatchObject({
      ok: true,
      status: "queued",
      deliveryId: "del-nina-1",
      agentId: SANDBOX_AGENT,
      sessionKey: NINA_SESSION_KEY,
      channel: "telegram",
      to: `telegram:${NINA_PEER_ID}`,
      accountId: "local-sage",
    });

    // Exactly one turn enqueued, with deliver: true on Nina's route, marked as owner, never ownerTurnAuthorized.
    expect(captured).toHaveLength(1);
    expect(deliverWithOwnerTurnAuthorization).not.toHaveBeenCalled();
    const enqueued = captured[0];
    expect(enqueued.sessionKey).toBe(NINA_SESSION_KEY);
    expect(enqueued.idempotencyKey).toBe("sandbox-nudge:call-nina-1");
    expect(enqueued.delivery).toEqual({
      deliver: true,
      channel: "telegram",
      accountId: "local-sage",
      to: `telegram:${NINA_PEER_ID}`,
    });
    expect(enqueued.input).toEqual({
      kind: "user",
      text: "Tell Nina the new test build is ready and ask her to try login.",
      inputProvenance: SANDBOX_OWNER_NUDGE_PROVENANCE,
    });
    expect(enqueued.input.kind === "user" && enqueued.input.inputProvenance?.origin).toBeUndefined();

    // Speaker classification marks it as owner (not the visitor).
    const ownerRow = {
      role: "user",
      provenance: SANDBOX_OWNER_NUDGE_PROVENANCE,
    };
    expect(userSpeakerKind(ownerRow)).toBe("owner");
    expect(userSpeakerLabel(ownerRow)).toBe("owner, private");

    // The sandboxed turn itself stays outside (never origin: "operator").
    const nudgedTurnOrigin = resolveTurnOrigin({
      sessionOrigin: "direct",
      messageOrigin: undefined,
      fromAnotherSession: false,
      systemEntry: false,
      scheduledEntry: false,
      entry: {
        provenanceKind: SANDBOX_OWNER_NUDGE_PROVENANCE.kind,
        senderIsOwner: false,
        externalChannel: true,
        chatType: "direct",
      },
    });
    expect(nudgedTurnOrigin.origin).toBe("direct");
    expect(nudgedTurnOrigin.origin).not.toBe("operator");

    // Even if the session row had no sessionOrigin yet, external_user + senderIsOwner=false is still outside.
    const unseededOrigin = resolveTurnOrigin({
      sessionOrigin: undefined,
      messageOrigin: undefined,
      fromAnotherSession: false,
      systemEntry: false,
      scheduledEntry: false,
      entry: {
        provenanceKind: SANDBOX_OWNER_NUDGE_PROVENANCE.kind,
        senderIsOwner: false,
        externalChannel: true,
        chatType: "direct",
      },
    });
    expect(unseededOrigin.origin).not.toBe("operator");
  });

  it("refuses a non-owner agent and refuses a contact/outside turn on main", async () => {
    await seedEvaPeerSession();
    const deliverNudge = vi.fn();

    // Non-owner worker agent -> refused.
    const workerTool = createSandboxNudgeTool(
      "worker",
      cfg,
      { operatorDeviceTurn: { origin: { origin: "operator", passedOn: false } } },
      { deliverNudge },
    );
    const workerRes = await workerTool.execute("call-worker", {
      agentId: SANDBOX_AGENT,
      sessionKey: NINA_SESSION_KEY,
      instruction: "Say hi",
    });
    expect(workerRes.details).toMatchObject({ ok: false, error: "not_owner" });

    // Sandboxed agent calling on itself -> refused.
    const selfTool = createSandboxNudgeTool(SANDBOX_AGENT, cfg, {}, { deliverNudge });
    const selfRes = await selfTool.execute("call-self", {
      agentId: SANDBOX_AGENT,
      sessionKey: NINA_SESSION_KEY,
      instruction: "Say hi",
    });
    expect(selfRes.details).toMatchObject({ ok: false, error: "not_owner" });

    // Contact / outside turn on main -> refused by outside-turn-gate AND in-tool guard.
    expect(isToolAllowedOnOutsideTurn("sandbox_nudge")).toBe(false);
    expect(
      checkOutsideTurnToolCall({
        toolName: "sandbox_nudge",
        agentId: "main",
        turnOrigin: { origin: "direct", passedOn: false },
      }),
    ).toMatchObject({ allowed: false, code: "outside_turn" });

    const contactTurnOnMain = createSandboxNudgeTool(
      "main",
      cfg,
      {
        sessionKey: "agent:main:telegram:default:direct:999",
        operatorDeviceTurn: { origin: { origin: "direct", passedOn: false } },
      },
      { deliverNudge },
    );
    const contactRes = await contactTurnOnMain.execute("call-contact", {
      agentId: SANDBOX_AGENT,
      sessionKey: NINA_SESSION_KEY,
      instruction: "Send Nina a message",
    });
    expect(contactRes.details).toMatchObject({ ok: false, error: "outside_turn" });
    expect(deliverNudge).not.toHaveBeenCalled();
  });

  it("refuses when no existing peer session exists, when session is not a peer chat, or when agent is not sandboxed", async () => {
    const deliverNudge = vi.fn();
    const tool = createSandboxNudgeTool(
      "main",
      cfg,
      { operatorDeviceTurn: { origin: { origin: "operator", passedOn: false } } },
      { deliverNudge },
    );

    // No existing peer session for Nina yet.
    const missingRes = await tool.execute("call-missing", {
      agentId: SANDBOX_AGENT,
      sessionKey: NINA_SESSION_KEY,
      instruction: "Write first to a stranger",
    });
    expect(missingRes.details).toMatchObject({ ok: false, error: "peer_session_not_found" });

    // Main session of the sandboxed agent (not a peer channel session).
    const mainSessionRes = await tool.execute("call-main-key", {
      agentId: SANDBOX_AGENT,
      sessionKey: `agent:${SANDBOX_AGENT}:main`,
      instruction: "Not a peer chat",
    });
    expect(mainSessionRes.details).toMatchObject({ ok: false, error: "not_peer_session" });

    // Non-sandboxed agent.
    const unjailedRes = await tool.execute("call-unjailed", {
      agentId: "worker",
      sessionKey: "agent:worker:telegram:default:direct:555000124",
      instruction: "Not jailed",
    });
    expect(unjailedRes.details).toMatchObject({ ok: false, error: "not_sandboxed" });

    // Session key belongs to a different agent.
    const mismatchRes = await tool.execute("call-mismatch", {
      agentId: SANDBOX_AGENT,
      sessionKey: "agent:worker:telegram:default:direct:555000124",
      instruction: "Wrong agent",
    });
    expect(mismatchRes.details).toMatchObject({ ok: false, error: "session_agent_mismatch" });

    expect(deliverNudge).not.toHaveBeenCalled();
  });

  it("keeps the sandboxed agent's tools unchanged in the nudged turn (no outbound tool, no sandbox_nudge, no timer)", async () => {
    await seedEvaPeerSession();

    // sandbox_nudge is off SANDBOX_BUILTINS, reserved in RESERVED_SANDBOX_TOOL_NAMES, and outside the jail ceiling.
    expect(SANDBOX_BUILTINS as readonly string[]).not.toContain("sandbox_nudge");
    expect(SANDBOX_BUILTINS as readonly string[]).not.toContain("oc_message");
    expect(SANDBOX_BUILTINS as readonly string[]).not.toContain("timer");
    expect(RESERVED_SANDBOX_TOOL_NAMES.has("sandbox_nudge")).toBe(true);
    expect(isWithinJailCeiling(SANDBOX_AGENT, "sandbox_nudge")).toBe(false);
    expect(isWithinJailCeiling(SANDBOX_AGENT, "oc_message")).toBe(false);
    expect(isWithinJailCeiling(SANDBOX_AGENT, "timer")).toBe(false);

    const sandboxConfig = resolveSandboxAgentTools(SANDBOX_AGENT);
    expect(sandboxConfig.allow).toEqual([...SANDBOX_BUILTINS].toSorted());

    const builtTools = createPlayerOneCodingTools({
      config: {
        ...cfg,
        agents: {
          list: [
            {
              id: SANDBOX_AGENT,
              sandbox: { mode: "all" },
              tools: sandboxConfig,
            },
          ],
        },
      } as PlayerOneConfig,
      sessionKey: NINA_SESSION_KEY,
      workspaceDir: env.directory,
      agentDir: env.directory,
      senderIsOwner: false,
    }).map((t) => t.name);

    expect(builtTools).not.toContain("sandbox_nudge");
    expect(builtTools).not.toContain("oc_message");
    expect(builtTools).not.toContain("message");
    expect(builtTools).not.toContain("timer");
    expect(builtTools).not.toContain("exec");
    expect(builtTools).not.toContain("sandbox_agent_edit");
  });

  it("durable queue dispatches one turn with deliver:true and never ownerTurnAuthorized", async () => {
    await seedEvaPeerSession();

    const dispatched: Array<{
      runParams: Record<string, unknown>;
      ownerTurnAuthorized: boolean | undefined;
    }> = [];
    const queueStore = createSessionInputQueueStore(getPlayerOneDb());
    const service = createGatewaySessionInputDeliveryService({
      store: queueStore,
      logger: { info: () => {}, warn: () => {}, debug: () => {} },
      subagent: {
        waitForRun: vi.fn(async () => ({ status: "ok" as const })),
      },
      runFromStoredAuthority: async (runParams, _runAuthority, _modelOverride, ownerTurnAuthorized) => {
        dispatched.push({
          runParams: runParams as unknown as Record<string, unknown>,
          ownerTurnAuthorized,
        });
        return { runId: "run-nina-1" };
      },
    });
    try {
      // Queue directly through the real sandbox owner nudge door bound to the queue store.
      createGatewayBoundSessionInputRuntime(service);

      const receipt = await deliverSandboxOwnerNudgeSessionInput({
        sessionKey: NINA_SESSION_KEY,
        idempotencyKey: "sandbox-nudge:queue-1",
        input: {
          kind: "user",
          text: "Tell Nina the new build is live.",
          inputProvenance: SANDBOX_OWNER_NUDGE_PROVENANCE,
        },
        delivery: {
          deliver: true,
          channel: "telegram",
          accountId: "local-sage",
          to: `telegram:${NINA_PEER_ID}`,
        },
      });
      expect(receipt.status).toBe("queued");

      // Stored item has deliver:true, localAuthor:owner, and NO ownerTurnAuthorized.
      const stored = queueStore.get(receipt.deliveryId);
      expect(stored?.payload.delivery).toEqual({
        deliver: true,
        channel: "telegram",
        accountId: "local-sage",
        to: `telegram:${NINA_PEER_ID}`,
      });
      expect(stored?.payload.ownerTurnAuthorized).toBeUndefined();
      expect(stored?.payload.input.kind).toBe("user");
      if (stored?.payload.input.kind === "user") {
        expect(stored.payload.input.inputProvenance).toEqual(SANDBOX_OWNER_NUDGE_PROVENANCE);
      }
      expect(dispatched.length).toBeLessThanOrEqual(1);
    } finally {
      service.stop();
      closeOrchestrationDb();
    }
  });
});
