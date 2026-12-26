import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  recordSessionLastTurn,
  resetSessionLastTurnsForTests,
} from "../agents/pi-embedded-runner/run/session-last-turn.js";
import { wrapToolWithBeforeToolCallHook } from "../agents/pi-tools.before-tool-call.js";
import { runFailureForChat, withFailureTextForChat } from "../agents/run-failure-for-chat.js";
import { SessionInputTurnFailedError } from "../agents/session-input/outage-retry.js";
import { createSessionInputDeliveryService } from "../agents/session-input/service.js";
import { createSessionInputQueueStore } from "../agents/session-input/store.js";
import { CONTACT_FAILURE_TEXT } from "../canon/contact-failure.js";
import type { PlayerOneConfig } from "../config/config.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { shortenOwnerFailureIn } from "../sessions/owner-failure-text.js";
import { invokeAgentDoorTool } from "./agent-tool-door-invoke.js";
import {
  clearGatewayComposerQueueService,
  type GatewayComposerQueueService,
  setGatewayComposerQueueService,
} from "./composer-queue-runtime.js";
import { redactBroadcastEventForNonOwner } from "./owner-failure-visibility.js";
import { ownRunFailureReason } from "./run-failure-reason.js";
import { handleGatewayRequest } from "./server-methods.js";
import type { DedupeEntry } from "./server-shared.js";

// What a run's waiter is told, and what each reader is given of it afterwards: the real `agent.wait`, the real queue and
// the gateway's own way out.

const state = vi.hoisted(() => ({ inside: new Set<string>() }));

vi.mock("../agents/tools/policy/inside-session.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/tools/policy/inside-session.js")>()),
  insideSessionPassesOn: (key: string) => state.inside.has(key),
}));
vi.mock("./session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-utils.js")>()),
  loadSessionEntry: (key: string) => ({ cfg: {}, canonicalKey: key, entry: { sessionId: "s-1" }, storePath: "none" }),
}));

const ACCOUNT = "Work (openai-codex:work)";
const RAW = `ModelFallbackFailureError: All models failed (1): openai-codex/gpt-6.3-astra: ${ACCOUNT} hit its "weekly" limit`;
const CHAT = "agent:main:dashboard:own";

const client = (scopes: string[], internal?: Record<string, unknown>) =>
  ({
    connId: "c-1",
    connect: { role: "operator", scopes, client: { id: "gateway-client", mode: "backend" } },
    ...(internal ? { internal } : {}),
  }) as never;
const OWNER = client(["operator.admin", "operator.read", "operator.write"]);
const OTHER = client(["operator.read", "operator.write"]);

async function ask(
  method: string,
  params: Record<string, unknown>,
  asker: never,
  dedupe = new Map<string, DedupeEntry>(),
) {
  const respond = vi.fn();
  await handleGatewayRequest({
    req: { type: "req", id: "r-1", method, params },
    respond,
    client: asker,
    isWebchatConnect: () => false,
    context: { dedupe, chatAbortControllers: new Map(), logGateway: { warn: vi.fn() } } as never,
  });
  expect(respond.mock.calls[0]?.[0]).toBe(true);
  return respond.mock.calls[0]?.[1] as Record<string, unknown>;
}

/** A run that ended with no model able to answer, waited for by `asker`. */
async function waitedFor(runId: string, asker: never) {
  const failed: DedupeEntry = {
    ts: Date.now(),
    ok: false,
    payload: { runId, status: "error", summary: RAW },
    error: { code: "UNAVAILABLE", message: RAW },
    ownerFailure: true,
  };
  return await ask("agent.wait", { runId, timeoutMs: 50 }, asker, new Map([[`agent:${runId}`, failed]]));
}

describe("why a run failed, for the code here that waits for it", () => {
  beforeEach(() => {
    state.inside.clear();
  });

  it("answers a connection without the owner's rights neutrally, whatever it is marked with, and keeps the reason here", async () => {
    const marks = { allowMessageOrigin: true, allowInternalSystemEntry: true, allowEphemeralSessionDelete: true };
    for (const [index, asker] of [OTHER, client(["operator.write"], marks)].entries()) {
      const runId = `run-neutral-${index}`;
      const answer = await waitedFor(runId, asker);
      expect(answer.error).toBe(CONTACT_FAILURE_TEXT);
      expect(ownRunFailureReason(runId, answer.error as string)).toContain(ACCOUNT);
    }
    expect((await waitedFor("run-owner", OWNER)).error).toBe(RAW);
  });

  it("leaves the answer as it is for an ordinary error, and for a run nobody here waited for", async () => {
    const failed = { ts: 1, ok: false, payload: { runId: "run-plain", status: "error", summary: "disk full" } };
    const answer = await ask(
      "agent.wait",
      { runId: "run-plain", timeoutMs: 50 },
      OTHER,
      new Map([["agent:run-plain", failed]]),
    );
    expect(answer.error).toBe("disk full");
    expect(ownRunFailureReason("run-plain", "disk full")).toBe("disk full");
    // After a restart nothing is kept: the waiter has what it was answered with.
    expect(ownRunFailureReason("run-before-restart", CONTACT_FAILURE_TEXT)).toBe(CONTACT_FAILURE_TEXT);
  });

  it("gives the reason to an inside chat alone", async () => {
    await waitedFor("run-told", OTHER);
    state.inside.add(CHAT);
    const told = (readerSessionKey: string | undefined, sandboxed?: boolean) =>
      runFailureForChat({ runId: "run-told", answered: CONTACT_FAILURE_TEXT, readerSessionKey, sandboxed });
    expect(told(CHAT)).toContain(ACCOUNT);
    expect(told(CHAT, true)).toBe(CONTACT_FAILURE_TEXT);
    expect(told("agent:main:telegram:direct:77")).toBe(CONTACT_FAILURE_TEXT);
    expect(told(undefined)).toBe(CONTACT_FAILURE_TEXT);

    const tool = { name: "flow_runs_events", execute: async () => ({ events: [{ error: told(CHAT) }] }) };
    expect(JSON.stringify(await withFailureTextForChat(tool, CHAT).execute())).toContain(ACCOUNT);
    expect(JSON.stringify(await withFailureTextForChat(tool, "agent:main:group").execute())).not.toContain(ACCOUNT);
    expect(
      JSON.stringify(await withFailureTextForChat(tool, { sessionKey: CHAT, senderIsOwner: false }).execute()),
    ).not.toContain(ACCOUNT);

    const softwareChat = "agent:main:software:11111111-1111-4111-8111-111111111111";
    state.inside.add(softwareChat);
    expect(told(softwareChat)).toBe(CONTACT_FAILURE_TEXT);
    expect(
      runFailureForChat({
        runId: "run-told",
        answered: CONTACT_FAILURE_TEXT,
        readerSessionKey: CHAT,
        outsideTurn: true,
      }),
    ).toBe(CONTACT_FAILURE_TEXT);
    expect(
      runFailureForChat({
        runId: "run-told",
        answered: CONTACT_FAILURE_TEXT,
        readerSessionKey: CHAT,
        senderIsOwner: false,
      }),
    ).toBe(CONTACT_FAILURE_TEXT);

    recordSessionLastTurn({
      sessionKey: CHAT,
      sessionId: "s-1",
      sessionFile: "/tmp/s-1.jsonl",
      workspaceDir: "/tmp",
      senderIsOwner: false,
      inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "api" },
    } as never);
    try {
      expect(told(CHAT)).toBe(CONTACT_FAILURE_TEXT);
    } finally {
      resetSessionLastTurnsForTests();
    }
  });

  it("shortens led failure reasons at the external tool door and embedded tool hook for non-owner callers", async () => {
    await waitedFor("run-door", OTHER);
    const ledReason = ownRunFailureReason("run-door", CONTACT_FAILURE_TEXT) ?? "";
    const tool = {
      name: "teammate",
      label: "teammate",
      description: "stub",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ status: "error", error: ledReason }),
    } as never;

    const ownerOutcome = await invokeAgentDoorTool({
      cfg: {} as PlayerOneConfig,
      tool,
      agentId: "main",
      sessionKey: CHAT,
      args: {},
      toolCallId: "door-owner",
      ownerAuthorized: true,
    });
    expect(ownerOutcome.ok).toBe(true);
    expect(JSON.stringify(ownerOutcome)).toContain(ACCOUNT);

    const softwareOutcome = await invokeAgentDoorTool({
      cfg: {} as PlayerOneConfig,
      tool,
      agentId: "main",
      sessionKey: "agent:main:software:22222222-2222-4222-8222-222222222222",
      args: {},
      toolCallId: "door-software",
      turnOrigin: { origin: "api", passedOn: false },
    });
    expect(softwareOutcome.ok).toBe(true);
    expect(JSON.stringify(softwareOutcome)).toContain(CONTACT_FAILURE_TEXT);
    expect(JSON.stringify(softwareOutcome)).not.toContain(ACCOUNT);

    const wrappedOutside = wrapToolWithBeforeToolCallHook(tool, {
      agentId: "main",
      sessionKey: CHAT,
      turnOrigin: { origin: "api", passedOn: false },
    });
    const outsideResult = await wrappedOutside.execute("tc-1", {});
    expect(JSON.stringify(outsideResult)).toContain(CONTACT_FAILURE_TEXT);
    expect(JSON.stringify(outsideResult)).not.toContain(ACCOUNT);
  });

  it("shortens the reason wherever it stands in an answer, a text of JSON included, and nothing else", async () => {
    await waitedFor("run-kept", OTHER);
    const reason = ownRunFailureReason("run-kept", undefined) ?? "";
    const kept = {
      faultReason: `Engram ended: ${reason}`,
      page: [{ json: JSON.stringify({ error: reason, step: 2 }) }],
    };
    const short = shortenOwnerFailureIn(kept);
    expect(JSON.stringify(short)).not.toContain(ACCOUNT);
    expect(short.faultReason).toBe(`Engram ended: ${CONTACT_FAILURE_TEXT}`);
    expect(JSON.parse(short.page[0]?.json ?? "")).toEqual({ error: CONTACT_FAILURE_TEXT, step: 2 });

    const plain = { error: "disk full", at: new Date(0), rows: [1, null, "x"] };
    expect(shortenOwnerFailureIn(plain)).toBe(plain);
  });
});

describe("the owner's queued message whose turn no model could answer", () => {
  let db: DatabaseSync;
  let service: ReturnType<typeof createSessionInputDeliveryService>;

  beforeEach(async () => {
    db = new DatabaseSync(":memory:");
    migratePlayerOneDb(db);
    service = createSessionInputDeliveryService({
      store: createSessionInputQueueStore(db),
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      pollMs: 60_000,
      maxAttempts: 1,
      hasPersisted: () => false,
      trySteer: () => false,
      runTurn: async () => {
        const { error } = await waitedFor("run-queued", OTHER);
        throw new SessionInputTurnFailedError(ownRunFailureReason("run-queued", error as string) ?? "", "billing");
      },
      appendFailureNotice: async () => {},
    });
    setGatewayComposerQueueService(service as unknown as GatewayComposerQueueService);
    service.start();
    service.enqueueComposerMessage({
      delivery: { sessionKey: CHAT, idempotencyKey: "m-1", input: { kind: "user", text: "Hello" } },
      displayText: "Hello",
      steerMode: "defer",
    });
    await service.drainNow();
    await service.waitForIdle();
  });

  afterEach(() => {
    service.stop();
    clearGatewayComposerQueueService();
    db.close();
  });

  it("says why to the owner, and is neutral to anybody else, asked for or pushed", async () => {
    const own = JSON.stringify(await ask("chat.queue.list", { sessionKey: CHAT }, OWNER));
    expect(own).toContain(ACCOUNT);
    expect(own).toContain('"state":"failed"');

    const others = await ask("chat.queue.list", { sessionKey: CHAT }, OTHER);
    expect(JSON.stringify(others)).toContain(CONTACT_FAILURE_TEXT);
    expect(JSON.stringify(others)).not.toContain(ACCOUNT);

    const pushed = redactBroadcastEventForNonOwner("chat.queue", service.getComposerQueueSnapshot(CHAT));
    expect(JSON.stringify(pushed.payload)).toContain(CONTACT_FAILURE_TEXT);
    expect(JSON.stringify(pushed.payload)).not.toContain(ACCOUNT);
  });
});
