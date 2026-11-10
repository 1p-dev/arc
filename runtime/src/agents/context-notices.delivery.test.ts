import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveSystemEntryToolDisable } from "../engram/runtime-policy.js";
import { requireNodeSqlite } from "../memory/sqlite.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { resolveCompactionBoundaries } from "./compaction-boundaries.js";
import { scanCompactionGeneration } from "./compaction-generation.js";
import { createContextNoticeMonitor, emitContextNotice, type ContextNotice } from "./context-notices.js";
import { createSessionInputDeliveryService, type SessionInputSteerCallbacks } from "./session-input/service.js";
import { createSessionInputQueueStore } from "./session-input/store.js";
import type { QueuedSessionInput } from "./session-input/types.js";

// A context notice goes through the central helper's own path, the durable
// per-session queue every system-type message uses (operator, 2026-11-10):
// the real service and store, with its catalogue check, its idempotency and
// its choice between joining a running turn and starting one.

const SESSION = "agent:main:notices";
const GENERATION = "none:anthropic/claude-test";
const services: Array<{ stop: () => void; close: () => void }> = [];

afterEach(() => {
  for (const service of services.splice(0)) {
    service.stop();
    service.close();
  }
});

function queue(trySteer: (item: unknown, callbacks: SessionInputSteerCallbacks) => boolean) {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  migratePlayerOneDb(db);
  const runTurn = vi.fn(async () => {});
  const service = createSessionInputDeliveryService({
    store: createSessionInputQueueStore(db),
    hasPersisted: () => false,
    trySteer: vi.fn(trySteer) as never,
    runTurn,
    appendFailureNotice: vi.fn(async () => {}),
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    now: () => 1_000,
    leaseMs: 1_000,
    pollMs: 60_000,
    retryDelayMs: () => 1,
  });
  service.start();
  services.push({ stop: () => service.stop(), close: () => db.close() });
  return { service, runTurn };
}

/** A notice the monitor decides, as the attempt does when a measurement passes 60%. */
function noticeAt(tokens: number): ContextNotice {
  const boundaries = resolveCompactionBoundaries({
    cfg: undefined,
    provider: "anthropic",
    model: "claude-test",
    modelContextWindow: 200_000,
    effectiveContextWindowTokens: 200_000,
    compactionReserveTokens: 0,
    managedCompaction: true,
  });
  const monitor = createContextNoticeMonitor({
    getBoundaries: () => boundaries,
    generation: GENERATION,
    scan: scanCompactionGeneration({ entries: [], model: "anthropic/claude-test", rearmBoundaryTokens: 0 }),
    warningGiven: false,
  });
  return monitor.observe(tokens)!;
}

async function emit(service: ReturnType<typeof queue>["service"], notice: ContextNotice) {
  const logWarn = vi.fn();
  emitContextNotice({
    sessionKey: SESSION,
    generation: GENERATION,
    model: "anthropic/claude-test",
    notice,
    actions: { compact: false, save: true, pin: false },
    deliver: async (params) => service.deliver(params),
    logWarn,
  });
  await vi.waitFor(() =>
    expect(service.deliveryStatus({ sessionKey: SESSION, idempotencyKey: keyFor(notice) }).status).not.toBe("missing"),
  );
  expect(logWarn).not.toHaveBeenCalled();
}

const keyFor = (notice: ContextNotice) => `context-notice:${SESSION}:${GENERATION}:${notice.mark}`;

describe("context notices through the central system-entry helper", () => {
  it("an idle session takes the notice as a turn of its own, with its tools and a reply nobody sees, once", async () => {
    const { service, runTurn } = queue(() => false);
    const notice = noticeAt(122_400);
    await emit(service, notice);
    await emit(service, notice);
    await service.drainNow();
    await service.waitForIdle();

    expect(runTurn).toHaveBeenCalledOnce();
    const item = (runTurn.mock.calls[0] as unknown[])[0] as QueuedSessionInput;
    expect(item.payload.steerMode).toBe("interrupt");
    expect(item.payload.input).toMatchObject({
      kind: "system",
      type: "context-notice",
      suppressAssistantDisplay: true,
    });
    const input = item.payload.input as { text: string; data?: unknown };
    expect(input.text).toContain("Your context is 61% full");
    expect(input.data).toMatchObject({ mark: 60, generation: GENERATION });
    // Its turn keeps the session's ordinary tools: the notice asks for saves and pins.
    expect(
      resolveSystemEntryToolDisable({
        agentId: "main",
        lane: undefined,
        inputType: "context-notice",
        inputDataKind: undefined,
        admission: undefined,
      }),
    ).toBeUndefined();
  });

  it("a running turn takes it at its next steering boundary, and no turn starts", async () => {
    let steered: SessionInputSteerCallbacks | undefined;
    const { service, runTurn } = queue((_item, callbacks) => {
      steered = callbacks;
      return true;
    });
    const notice = noticeAt(165_000);
    await emit(service, notice);
    await vi.waitFor(() => expect(steered).toBeDefined());
    steered?.onDrained();
    await vi.waitFor(() =>
      expect(service.deliveryStatus({ sessionKey: SESSION, idempotencyKey: keyFor(notice) }).status).toBe("processed"),
    );
    expect(runTurn).not.toHaveBeenCalled();
  });
});
