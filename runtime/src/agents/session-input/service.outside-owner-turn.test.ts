/**
 * An outside message queued for a chat whose running turn holds the owner's tools is refused by that run's steer gate
 * (`outsideMessageRefusedBy`, `pi-embedded-runner/runs.ts`) and still runs: once, as a turn of its own. The queue, the
 * steer gate and the run registry are real; only the turn itself is replaced.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { __testing, setActiveEmbeddedRun } from "../pi-embedded-runner/runs.js";
import { __testingPendingSteers } from "../steering-pending.js";
import { steerIntoActiveRun } from "../steering.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../turn-origin.js";
import { createSessionInputDeliveryService } from "./service.js";
import { createSessionInputQueueStore } from "./store.js";
import type { QueuedSessionInput } from "./types.js";

const SESSION = "agent:main:main";
const OWNER_RUN = "run-owner";
const databases: Array<{ close(): void }> = [];

afterEach(() => {
  __testing.resetActiveEmbeddedRuns();
  __testingPendingSteers.reset();
  resetRunTurnOriginsForTest();
  for (const db of databases.splice(0)) {
    db.close();
  }
});

describe("an outside message beside an owner turn", () => {
  it("is refused by the running owner turn, waits, and runs once, in order, as a turn of its own", async () => {
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migratePlayerOneDb(db);
    const store = createSessionInputQueueStore(db);

    const joined: unknown[] = [];
    setActiveEmbeddedRun(
      "sid-owner",
      {
        queueMessage: async () => {},
        steerCustom: (message) => {
          joined.push(message);
          return { role: "custom", ...message };
        },
        steerMessage: (message) => {
          joined.push(message);
          return message;
        },
        isStreaming: () => true,
        isCompacting: () => false,
        abort: () => {},
        ownerTurn: true,
        runId: OWNER_RUN,
      },
      SESSION,
      "main",
    );
    const release = holdRunTurnOrigin(OWNER_RUN, { origin: "direct", passedOn: true }, SESSION);

    const refusals: string[] = [];
    const turns: QueuedSessionInput[] = [];
    const runTurn = vi.fn(async (item: QueuedSessionInput) => {
      turns.push(item);
    });
    const appendFailureNotice = vi.fn(async () => {});
    const notifySender = vi.fn(async () => {});
    const service = createSessionInputDeliveryService({
      store,
      logger: { info: vi.fn(), warn: vi.fn() },
      hasPersisted: () => false,
      trySteer: (item, callbacks) => {
        const input = item.payload.input;
        if (input.kind !== "user") {
          return false;
        }
        return steerIntoActiveRun("sid-owner", input.text, {
          source: "remote_peer",
          sessionKey: SESSION,
          ...(input.inputProvenance ? { inputProvenance: input.inputProvenance } : {}),
          onRejected: (reason) => {
            refusals.push(reason);
            callbacks.onRefused?.(reason);
          },
          onDrained: callbacks.onDrained,
          onLost: callbacks.onLost,
        });
      },
      runTurn,
      appendFailureNotice,
      notifySender,
      pollMs: 25,
    });
    service.start();
    try {
      const receipts = ["peer-message-1", "peer-message-2"].map((key, index) =>
        service.deliver({
          sessionKey: SESSION,
          idempotencyKey: key,
          steerMode: "interrupt",
          input: {
            kind: "user",
            text: `Message ${index + 1} from another instance's agent`,
            inputProvenance: { kind: "remote_peer", origin: "remote" },
          },
        }),
      );
      await vi.waitFor(() => {
        expect(runTurn).toHaveBeenCalledTimes(2);
      });
      await service.drainNow();
      await service.waitForIdle();

      // Refused by the owner turn, so nothing joined it.
      expect(refusals).toContain("origin_mismatch");
      expect(joined).toEqual([]);
      // Each arrives once, in the order sent, as a turn of its own.
      expect(turns.map((turn) => turn.idempotencyKey)).toEqual(["peer-message-1", "peer-message-2"]);
      // Each turn carries the message's own stamp and no owner authority.
      for (const turn of turns) {
        expect(turn.payload).not.toHaveProperty("runAuthority");
        expect(turn.payload).not.toHaveProperty("ownerTurnAuthorized");
        const input = turn.payload.input;
        expect(input.kind === "user" ? input.inputProvenance : undefined).toEqual({
          kind: "remote_peer",
          origin: "remote",
        });
      }
      // The sender is never told it failed: queued, then delivered.
      expect(receipts.map((receipt) => receipt.status)).toEqual(["queued", "queued"]);
      expect(appendFailureNotice).not.toHaveBeenCalled();
      expect(notifySender).not.toHaveBeenCalled();
      expect(store.countQueued(SESSION)).toBe(0);
    } finally {
      service.stop();
      release();
    }
  });
});
