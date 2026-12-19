/**
 * Harness-woken runs and turn-use scope isolation (T-1208):
 * - A between-turns `teammate_send` from an inside (operator-origin) harness session must wake an operator session
 *   whose run reads inside, with no `not_for_others` refusal on accounts off for others.
 * - A message from a contact-origin harness session must still leave the woken run outside (from its own durable
 *   provenance, never because the sender's AsyncLocalStorage leaked).
 * - An outside caller kicking `session-input` must not poison an unrelated queued operator delivery drained on the
 *   same tick.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import type { McpSessionActor } from "../../mcp-server/session-actor.js";
import type { McpSessionToolDefinition } from "../../mcp-server/tool-definition.js";
import { runMcpSessionTool } from "../../mcp-server/tool-runner.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import type { TurnUseContext } from "../../sessions/turn-use-context.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import {
  productionProviderAccessDeps,
  type ProviderAccessDeps,
  resolveProviderAccess,
} from "../providers/provider-access.js";
import { readTurnUseContextOfRun } from "../turn-use-context-of-run.js";
import { currentTurnUseScope, runInTurnUseScope } from "../turn-use-scope.js";
import { createSessionInputQueueStore } from "./store.js";

const INSIDE_HARNESS = "agent:claude:acp:inside-harness";
const CONTACT_HARNESS = "agent:claude:acp:contact-harness";
const MANAGER_SESSION = "agent:main:main";
const OFF_KEY = "fixture-off-key"; // secret-scan-ok: inert fixture
const OFF = { allowed: false, by: "operator", at: "2026-12-08T00:00:00.000Z" };

const mocks = vi.hoisted(() => ({
  sessionOrigins: new Map<string, "operator" | "contact" | undefined>(),
  loadSessionEntry: vi.fn((sessionKey: string) => ({
    cfg: { agents: { list: [{ id: "main", default: true }] } },
    entry: { sessionId: "manager-session", messageOrigin: "operator" },
    canonicalKey: sessionKey,
    storePath: "missing-sessions.db",
  })),
  steerSystemEntryIntoActiveRun: vi.fn(() => false),
  steerIntoActiveRun: vi.fn(() => false),
}));

vi.mock("../../gateway/session-utils.js", () => ({
  loadSessionEntry: mocks.loadSessionEntry,
}));

vi.mock("../steering.js", () => ({
  steerSystemEntryIntoActiveRun: mocks.steerSystemEntryIntoActiveRun,
  steerIntoActiveRun: mocks.steerIntoActiveRun,
}));

vi.mock("../../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/session-origin.js")>()),
  readSessionOrigin: (sessionKey: string) => mocks.sessionOrigins.get(sessionKey),
}));

import { createGatewaySessionInputDeliveryService } from "./gateway.js";

const databases: Array<{ close(): void }> = [];
const services: Array<{ stop(): void }> = [];

function authStoreOffForOthers(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "acme:off": { type: "api_key", provider: "acme", key: OFF_KEY },
    },
    order: { acme: ["acme:off"] },
    othersUse: { "acme:off": OFF },
  } as AuthProfileStore;
}

function providerDeps(): ProviderAccessDeps {
  const store = authStoreOffForOthers();
  return {
    ...productionProviderAccessDeps,
    authStore: () => store,
    providerRow: () => undefined,
    resolveKey: async () => OFF_KEY,
  };
}

function betweenTurnsActor(sessionKey: string): McpSessionActor {
  return {
    logId: "credential=hs_test",
    sessionKey,
    agentId: "claude",
    speakerKey: sessionKey,
    requireStanding: () => "harness",
    // Between turns, `readHarnessTurnOrigin` returns `{ origin: { passedOn: true } }` with no `runId`.
    turn: () => ({ origin: { passedOn: true } }),
  };
}

async function makeHarnessService() {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  databases.push(db);
  migratePlayerOneDb(db);
  const store = createSessionInputQueueStore(db);

  const observations: Array<{
    ambientBeforeRun: TurnUseContext | undefined;
    wokenRunScope: TurnUseContext | undefined;
    access: Awaited<ReturnType<typeof resolveProviderAccess>>;
  }> = [];

  let runCounter = 0;
  const service = createGatewaySessionInputDeliveryService({
    store,
    logger: { info: () => {}, warn: () => {} },
    subagent: {
      waitForRun: async () => ({ status: "ok" }),
    },
    runFromStoredAuthority: async (runParams) => {
      const ambientBeforeRun = currentTurnUseScope();
      // Mirrors `commands/agent.ts:2003-2015` and `pi-embedded-runner/run.ts:476-479,554` on an idle lane:
      // the woken run computes its own turn from durable provenance and enters `runInTurnUseScope`.
      const turnContext = readTurnUseContextOfRun({
        sessionKey: runParams.sessionKey,
        ...(runParams.inputProvenance ? { inputProvenance: runParams.inputProvenance } : {}),
        trigger: "user",
      });
      await runInTurnUseScope(turnContext, async () => {
        const access = await resolveProviderAccess({ provider: "acme" }, providerDeps());
        observations.push({
          ambientBeforeRun,
          wokenRunScope: currentTurnUseScope(),
          access,
        });
      });
      runCounter += 1;
      return { runId: `woken-run-${runCounter}` };
    },
  });
  services.push(service);
  service.start();
  // Drain the boot-time kick so `kickHandle` is idle (as on a running gateway) before any test delivers a message.
  await service.waitForIdle();
  return { service, observations };
}

afterEach(() => {
  for (const service of services.splice(0)) {
    service.stop();
  }
  for (const db of databases.splice(0)) {
    db.close();
  }
  mocks.sessionOrigins.clear();
  mocks.loadSessionEntry.mockClear();
  mocks.steerSystemEntryIntoActiveRun.mockClear();
  mocks.steerIntoActiveRun.mockClear();
});

describe("harness-woken runs and turn-use scope isolation (T-1208)", () => {
  it("keeps a run woken by an inside harness session's between-turns teammate_send inside, with no not_for_others refusal", async () => {
    mocks.sessionOrigins.set(INSIDE_HARNESS, "operator");
    mocks.sessionOrigins.set(MANAGER_SESSION, "operator");
    const { service, observations } = await makeHarnessService();

    const teammateSend: McpSessionToolDefinition = {
      name: "teammate_send",
      description: "wakes the manager session through session-input",
      inputSchema: {},
      async run() {
        await service.deliver({
          sessionKey: MANAGER_SESSION,
          idempotencyKey: "inside-harness-wake",
          steerMode: "interrupt",
          input: {
            kind: "user",
            text: "Step 1 done.",
            inputProvenance: {
              kind: "inter_session",
              sourceSessionKey: INSIDE_HARNESS,
              sourceTool: "teammate_send",
              origin: "operator",
            },
          },
        });
        return { text: "sent" };
      },
    };

    await runMcpSessionTool({
      tool: teammateSend,
      actor: betweenTurnsActor(INSIDE_HARNESS),
      args: {},
    });
    await service.waitForIdle();

    expect(observations).toHaveLength(1);
    expect(observations[0].ambientBeforeRun).toBeUndefined();
    expect(observations[0].wokenRunScope).toEqual({ unattended: false, outside: false, poolId: "default" });
    expect(observations[0].access).toMatchObject({ ok: true, profileId: "acme:off" });
  });

  it("keeps a run woken by a contact-origin harness session outside from durable provenance, without leaking sender scope", async () => {
    mocks.sessionOrigins.set(CONTACT_HARNESS, "contact");
    mocks.sessionOrigins.set(MANAGER_SESSION, "operator");
    const { service, observations } = await makeHarnessService();

    const teammateSend: McpSessionToolDefinition = {
      name: "teammate_send",
      description: "wakes the manager session from a contact harness",
      inputSchema: {},
      async run() {
        await service.deliver({
          sessionKey: MANAGER_SESSION,
          idempotencyKey: "contact-harness-wake",
          steerMode: "interrupt",
          input: {
            kind: "user",
            text: "Contact message.",
            inputProvenance: {
              kind: "inter_session",
              sourceSessionKey: CONTACT_HARNESS,
              sourceTool: "teammate_send",
              origin: "contact",
            },
          },
        });
        return { text: "sent" };
      },
    };

    await runMcpSessionTool({
      tool: teammateSend,
      actor: betweenTurnsActor(CONTACT_HARNESS),
      args: {},
    });
    await service.waitForIdle();

    expect(observations).toHaveLength(1);
    // Detached from the sender's AsyncLocalStorage; the woken run is judged outside by its own durable provenance.
    expect(observations[0].ambientBeforeRun).toBeUndefined();
    expect(observations[0].wokenRunScope).toEqual({ unattended: false, outside: true, poolId: "default" });
    expect(observations[0].access).toMatchObject({
      ok: false,
      reason: "not-for-others",
      refusal: "not_for_others",
    });
  });

  it("detaches an outside caller's turn-use scope when delivering or draining an operator session wake", async () => {
    mocks.sessionOrigins.set(MANAGER_SESSION, "operator");
    const { service, observations } = await makeHarnessService();

    // Even when the kicker runs inside an outside scope, the woken operator run does not inherit it.
    await runInTurnUseScope({ unattended: false, outside: true }, async () => {
      await service.deliver({
        sessionKey: MANAGER_SESSION,
        idempotencyKey: "outside-kicker-defer",
        steerMode: "defer",
        input: {
          kind: "user",
          text: "Operator-origin wake.",
          inputProvenance: {
            kind: "inter_session",
            sourceSessionKey: INSIDE_HARNESS,
            sourceTool: "teammate_send",
            origin: "operator",
          },
        },
      });
    });
    await service.waitForIdle();

    expect(observations).toHaveLength(1);
    expect(observations[0].ambientBeforeRun).toBeUndefined();
    expect(observations[0].wokenRunScope).toEqual({ unattended: false, outside: false, poolId: "default" });
    expect(observations[0].access).toMatchObject({ ok: true, profileId: "acme:off" });
  });
});
