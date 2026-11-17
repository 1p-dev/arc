import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import { fenceSessionForHalt, liftHaltFence } from "../halt-fence.js";
import type { QueuedSessionInput } from "./types.js";

const loadSessionEntryMock = vi.hoisted(() => vi.fn());
const updateMock = vi.hoisted(() => vi.fn());
vi.mock("../../gateway/session-utils.js", () => ({ loadSessionEntry: loadSessionEntryMock }));
vi.mock("../../config/sessions/session-store.js", () => ({ SessionStore: { update: updateMock } }));

const { createGatewayPreHaltGuard } = await import("./pre-halt.js");

const WORKER = "agent:main:subagent:worker";

const row = (overrides: Partial<QueuedSessionInput> & { input?: QueuedSessionInput["payload"]["input"] } = {}) =>
  ({
    deliveryId: "d1",
    sessionKey: WORKER,
    idempotencyKey: "note",
    inputKind: "user",
    payload: { version: 1, input: overrides.input ?? { kind: "user", text: "Add a section." } },
    attempts: 0,
    availableAt: 0,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  }) as QueuedSessionInput;

let stored: Partial<SessionEntry>;

beforeEach(() => {
  stored = { sessionId: "sid" };
  loadSessionEntryMock.mockReset();
  loadSessionEntryMock.mockImplementation(() => ({ entry: stored, storePath: "/store", canonicalKey: WORKER }));
  updateMock.mockReset();
  updateMock.mockImplementation(
    async (_path: string, _key: string, change: (e: SessionEntry) => Promise<SessionEntry>) => {
      stored = await change(stored as SessionEntry);
    },
  );
});

afterEach(() => {
  liftHaltFence(WORKER);
});

describe("the gateway's guard for a halted session", () => {
  it("drops a row queued before the halt, and only that: a row written after it, or at the same instant, runs", () => {
    stored = { sessionId: "sid", haltedAt: 5_000, haltedBy: "agent:main:subagent:manager" };
    const guard = createGatewayPreHaltGuard();

    expect(guard.shouldDrop(row({ createdAt: 4_999 }))).toBe(true);
    expect(guard.shouldDrop(row({ createdAt: 5_000 }))).toBe(false);
    expect(guard.shouldDrop(row({ createdAt: 9_000 }))).toBe(false);
  });

  it("drops nothing of a session no manager halted: an ordinary chat, the operator's own Stop", () => {
    const guard = createGatewayPreHaltGuard();

    expect(guard.shouldDrop(row({ createdAt: 1 }))).toBe(false);
    expect(loadSessionEntryMock).toHaveBeenCalledWith(WORKER);
  });

  it("drops nothing once the halt has been lifted, which clears haltedAt", () => {
    stored = { sessionId: "sid", haltedAt: undefined };

    expect(createGatewayPreHaltGuard().shouldDrop(row({ createdAt: 1 }))).toBe(false);
  });

  it("holds a session a stop is cutting the turn of, by its lower-cased key, until the fence is lifted", () => {
    const guard = createGatewayPreHaltGuard();
    fenceSessionForHalt("Agent:Main:Subagent:Worker");

    expect(guard.heldSessions()).toContain(WORKER);
    liftHaltFence(WORKER);
    expect(guard.heldSessions()).not.toContain(WORKER);
  });
});

describe("what a dropped row leaves for the position's next holder", () => {
  it("a person's own words go on the halted row as the halt's own drop keeps them", async () => {
    stored = { sessionId: "sid", haltedAt: 5_000 };
    await createGatewayPreHaltGuard().keep?.(row({ input: { kind: "user", text: "Make it a checklist." } }));

    expect(updateMock).toHaveBeenCalledWith("/store", WORKER, expect.any(Function));
    expect(stored.haltedInputs).toEqual([
      expect.objectContaining({
        idempotencyKey: "note",
        queuedAt: 1_000,
        from: "operator",
        input: { text: "Make it a checklist." },
      }),
    ]);
  });

  it("a teammate's message keeps its sender, and one already kept stays, oldest first", async () => {
    stored = {
      sessionId: "sid",
      haltedAt: 5_000,
      haltedInputs: [{ idempotencyKey: "earlier", queuedAt: 500, from: "operator", preview: "Earlier." }],
    };

    await createGatewayPreHaltGuard().keep?.(
      row({
        idempotencyKey: "later",
        input: {
          kind: "user",
          text: "Use plain prose.",
          inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:main", sourceTool: "teammate" },
        },
      }),
    );

    expect(stored.haltedInputs?.map((kept) => [kept.idempotencyKey, kept.from])).toEqual([
      ["earlier", "operator"],
      ["later", "agent:main:main"],
    ]);
  });

  it("keeps nothing once the halt has been lifted since the row was judged", async () => {
    stored = { sessionId: "sid" };

    await createGatewayPreHaltGuard().keep?.(row());

    expect(stored.haltedInputs).toBeUndefined();
  });

  it("a timer's callback or a command's exit is not kept: nobody wrote it", async () => {
    await createGatewayPreHaltGuard().keep?.(
      row({ inputKind: "system", input: { kind: "system", type: "tool-call-recovery", text: "Check." } }),
    );

    expect(updateMock).not.toHaveBeenCalled();
  });

  it("a session with no row has nowhere to keep it, and keeps nothing", async () => {
    loadSessionEntryMock.mockReturnValue({ entry: undefined, storePath: "/store", canonicalKey: WORKER });

    await createGatewayPreHaltGuard().keep?.(row());

    expect(updateMock).not.toHaveBeenCalled();
  });
});
