import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { configureTurnBudget, resetTurnBudgetForTests, type TurnSlotRequest } from "../../process/turn-budget.js";
import type { ReadTurnOrigin } from "../turn-origin.js";
import { STARTING_MESSAGES, type StartingMessage } from "./operator-run.fixture.js";
import { makeAttemptResult } from "./run.overflow-compaction.fixture.js";
import {
  loadRunOverflowCompactionHarness,
  mockedEnqueueCommandInLane,
  mockedRunEmbeddedAttempt,
  overflowBaseRunParams,
  resetRunOverflowCompactionHarnessMocks,
} from "./run.overflow-compaction.harness.js";
import type { RunEmbeddedPiAgentParams } from "./run/params.js";

let runEmbeddedPiAgent: typeof import("./run.js").runEmbeddedPiAgent;
let heldOrigin: ReadTurnOrigin = { passedOn: false };
const slotRequests: (TurnSlotRequest | null)[] = [];

/**
 * #224b: the runner marks the operator's own message, and hands the mark to
 * both queues it waits in: its chat's own lane and the turn limit's slot.
 * The origin the run reads is the real rule's for each message
 * (`operator-run.fixture.ts`); only the store read behind it is replaced.
 */
describe("runEmbeddedPiAgent puts the operator's own message first (#224b)", () => {
  beforeAll(async () => {
    vi.doMock("../turn-origin.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../turn-origin.js")>()),
      readTurnOrigin: () => heldOrigin,
    }));
    vi.doMock("../../process/turn-budget.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../../process/turn-budget.js")>();
      return {
        ...actual,
        withTurnSlot: (request: TurnSlotRequest | null, body: () => Promise<unknown>) => {
          slotRequests.push(request);
          return actual.withTurnSlot(request, body);
        },
      };
    });
    await loadRunOverflowCompactionHarness();
    // The harness names the global lane "global-lane", which has no turn class,
    // so a run would ask for no slot. Here it runs on `main`, as a chat does.
    vi.doMock("./lanes.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./lanes.js")>()),
      resolveSessionLane: vi.fn(() => "session-lane"),
      resolveGlobalLane: vi.fn(() => "main"),
    }));
    vi.resetModules();
    ({ runEmbeddedPiAgent } = await import("./run.js"));
  });

  beforeEach(() => {
    resetRunOverflowCompactionHarnessMocks();
    slotRequests.length = 0;
    mockedRunEmbeddedAttempt.mockResolvedValue(makeAttemptResult());
    // The one limit, as the gateway applies it (gateway/server-lanes.ts).
    resetTurnBudgetForTests();
    configureTurnBudget({ budget: 12, mode: "global", operatorFirst: true });
  });

  afterAll(() => {
    resetTurnBudgetForTests();
  });

  async function run(message: StartingMessage): Promise<{ sessionLane: unknown; slot: unknown }> {
    heldOrigin = message.turn;
    // The facts are the runner's own params; the fixture types them loosely.
    await runEmbeddedPiAgent({ ...overflowBaseRunParams, ...(message.run as Partial<RunEmbeddedPiAgentParams>) });
    const sessionCall = (mockedEnqueueCommandInLane.mock.calls as unknown[][]).find(
      ([lane]) => lane === "session-lane",
    );
    return {
      sessionLane: (sessionCall?.[2] as { operator?: boolean } | undefined)?.operator,
      slot: slotRequests.at(-1)?.operator,
    };
  }

  it("marks the operator's message in its chat's lane and for its turn slot", async () => {
    expect(await run(STARTING_MESSAGES.operator)).toEqual({ sessionLane: true, slot: true });
  });

  it("marks neither for a contact's message, a teammate's or the runtime's own entry", async () => {
    for (const message of [STARTING_MESSAGES.contact, STARTING_MESSAGES.teammate, STARTING_MESSAGES.systemEntry]) {
      mockedEnqueueCommandInLane.mockClear();
      expect(await run(message)).toEqual({ sessionLane: false, slot: false });
    }
  });

  it('marks nothing under "lanes", the older order the off switch puts back', async () => {
    configureTurnBudget({ budget: 12, mode: "lanes", operatorFirst: false });
    expect(await run(STARTING_MESSAGES.operator)).toEqual({ sessionLane: false, slot: false });
  });
});
