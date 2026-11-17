import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLockServiceDepsForTests } from "../../locks/service-state.js";
import { claimLock, lockStatus } from "../../locks/service.js";
import { startLockService, stopLockService } from "../../locks/sweeper.js";
import { readLockClaim } from "../../locks/validate.js";
import { setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";
import type { PlannedLabelTakeover } from "./label-takeover.js";

/**
 * A replacement takes over what its position's last holder held, loudly
 * (Frank, 2026-11-17): the start's result counts it, and one system entry
 * tells the new session before its first message.
 */

const append = vi.fn();
const releaseLocks = vi.fn();

const { describePositionTakeOver, settlePositionTakeOver } = await import("./position-takeover.js");

const settle = (params: Omit<Parameters<typeof settlePositionTakeOver>[0], "deps">) =>
  settlePositionTakeOver({ ...params, deps: { appendEntry: append, releaseLocks } });

const PLAN: PlannedLabelTakeover = {
  kind: "planned",
  label: "release-writer",
  holderKey: "agent:worker:subagent:a2a-old",
  agentId: "worker",
  movedTo: "release-writer~s-old",
  claimLabel: "release-writer~new-1234abcd",
  parentKey: "agent:main:subagent:manager",
  position: {},
  endedAs: "halted",
};

const NEW = "agent:worker:subagent:a2a-new";

beforeEach(() => {
  append.mockReset();
  append.mockResolvedValue({ ok: true });
  releaseLocks.mockReset();
  releaseLocks.mockResolvedValue({ released: [], left: [] });
});

describe("describePositionTakeOver: what the new session is told", () => {
  it("names the position, the old holder and how it ended, and what came", () => {
    const text = describePositionTakeOver({ plan: PLAN, todos: 2, pins: { carried: 3, notCarried: [] } });

    expect(text).toContain('You have taken over the position "release-writer"');
    expect(text).toContain("agent:worker:subagent:a2a-old, was halted");
    expect(text).toContain('labelled "release-writer~s-old" now, and its place in the tree is yours.');
    expect(text).toContain("From it you have 2 open todo items (todo action=view lists them) and 3 pins.");
    expect(text).toContain("its history stay with it, under its own key, agent:worker:subagent:a2a-old.");
  });

  it("names each pin that did not come, and why, with a long text cut short", () => {
    const text = describePositionTakeOver({
      plan: { ...PLAN, endedAs: "failed" },
      todos: 0,
      pins: {
        carried: 0,
        notCarried: [
          { kind: "file", value: "arc/OLD.md", reason: '"arc/OLD.md" is not in the session\'s workspace.' },
          { kind: "text", value: `Remember ${"x".repeat(200)}`, reason: "The pins would pass the limit." },
        ],
      },
    });

    expect(text).toContain(", failed;");
    expect(text).toContain("It had no open todo items to pass on.");
    expect(text).toContain("2 of its pins did not come with it: arc/OLD.md: ");
    expect(text).toContain('a text ("Remember xxx');
    expect(text).not.toContain("x".repeat(100));
  });

  it("says plainly when there was nothing to pass on", () => {
    const text = describePositionTakeOver({ plan: PLAN, todos: 0, pins: { carried: 0, notCarried: [] } });

    expect(text).toContain("It had no open todo items or pins to pass on.");
  });

  it("says when the holder's pins could not be read", () => {
    const text = describePositionTakeOver({
      plan: PLAN,
      todos: 1,
      pins: { carried: 0, notCarried: [], unreadable: true },
    });

    expect(text).toContain("Its pins could not be read");
  });
});

// Frank, 2026-11-17: the replacement cannot know the state of the work under
// the old holder's locks, so they are released, and named.
describe("settlePositionTakeOver: the old holder's locks", () => {
  it("releases what the old holder held and leaves its queues, naming each apart, in the result and to the new session", async () => {
    releaseLocks.mockResolvedValue({ released: ["deploy-mai", "test-runner"], left: ["release-train"] });
    const report = await settle({ plan: PLAN, newSessionKey: NEW, todos: 0, pins: { carried: 0, notCarried: [] } });

    expect(releaseLocks).toHaveBeenCalledWith(PLAN.holderKey);
    expect(report).toEqual({
      tookOver: { todos: 0, pins: 0 },
      locksReleased: ["deploy-mai", "test-runner"],
      lockWaitsLeft: ["release-train"],
    });
    const entry = append.mock.calls[0]?.[0];
    expect(String(entry?.text)).toContain(
      "Its locks were released, since you cannot know how far the work under them got: deploy-mai, test-runner. Claim again what you need.",
    );
    expect(String(entry?.text)).toContain("It was queued for release-train, and those queues were left.");
    expect(entry?.data).toMatchObject({
      locksReleased: ["deploy-mai", "test-runner"],
      lockWaitsLeft: ["release-train"],
    });
  });

  it("names a long list of locks only in part", async () => {
    const many = Array.from({ length: 10 }, (_, index) => `lock-${index}`);
    releaseLocks.mockResolvedValue({ released: many, left: [] });
    await settle({ plan: PLAN, newSessionKey: NEW, todos: 0, pins: { carried: 0, notCarried: [] } });

    expect(String(append.mock.calls[0]?.[0]?.text)).toContain("lock-7 and 2 more.");
  });

  it("says nothing of locks when it held none", async () => {
    const report = await settle({ plan: PLAN, newSessionKey: NEW, todos: 0, pins: { carried: 0, notCarried: [] } });

    expect(report).not.toHaveProperty("locksReleased");
    expect(report).not.toHaveProperty("lockWaitsLeft");
    expect(String(append.mock.calls[0]?.[0]?.text)).not.toMatch(/locks were released|queued for/);
  });

  it("says so loudly when the lock store could not release them, and still writes the entry", async () => {
    releaseLocks.mockRejectedValue(new Error("database is locked"));
    const report = await settle({ plan: PLAN, newSessionKey: NEW, todos: 1, pins: { carried: 0, notCarried: [] } });

    expect(report).toEqual({ tookOver: { todos: 1, pins: 0 }, locksReleased: "failed" });
    expect(String(append.mock.calls[0]?.[0]?.text)).toContain("Its locks could not all be released");
  });

  // The default wiring, on a real lock store, as a chat moved to the Trash is tested.
  describe("on the lock store", () => {
    let scratch = "";
    let delivered: DeliverSessionInputParams[] = [];
    const holder = (sessionKey: string) => ({ sessionKey, agentId: "worker" });
    const claim = (resource: string) => {
      const input = readLockClaim({ resource, reason: "the release notes", ttl_minutes: 20 });
      if ("error" in input) {
        throw new Error(input.error);
      }
      return input;
    };

    beforeEach(async () => {
      scratch = fs.mkdtempSync(path.join(os.tmpdir(), "takeover-locks-"));
      setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
      delivered = [];
      setLockServiceDepsForTests({
        deliver: async (params) => {
          delivered.push(params);
          return { deliveryId: `d${delivered.length}`, status: "queued" };
        },
      });
      await startLockService();
    });

    afterEach(() => {
      stopLockService();
      setLockServiceDepsForTests(null);
      setPlayerOneDbPathForTests(null);
      fs.rmSync(scratch, { recursive: true, force: true });
    });

    it("gives up the old holder's claims, whatever the case of its key, and the next waiter is granted, never the old holder", async () => {
      const other = "agent:main:subagent:other";
      await claimLock(holder(PLAN.holderKey), claim("lc-release"), { queue: false });
      await claimLock(holder(other), claim("lc-release"), { queue: true });
      await claimLock(holder(other), claim("deploy-mai"), { queue: false });
      await claimLock(holder(PLAN.holderKey), claim("deploy-mai"), { queue: true });

      const report = await settlePositionTakeOver({
        plan: { ...PLAN, holderKey: PLAN.holderKey.toUpperCase() },
        newSessionKey: NEW,
        todos: 0,
        pins: { carried: 0, notCarried: [] },
        deps: { appendEntry: append },
      });

      expect(report).toMatchObject({ locksReleased: ["lc-release"], lockWaitsLeft: ["deploy-mai"] });
      const board = (await lockStatus()).map((entry) => [entry.resource, entry.sessionKey, entry.state].join(" "));
      expect(board.toSorted()).toEqual([`deploy-mai ${other} held`, `lc-release ${other} held`]);
      expect(delivered.map((params) => params.sessionKey)).toEqual([other]);
    });
  });
});

describe("settlePositionTakeOver: the result's counts, and the entry", () => {
  it("counts what came and what did not, and writes one entry for the new session", async () => {
    const report = await settle({
      plan: PLAN,
      newSessionKey: NEW,
      todos: 2,
      pins: { carried: 1, notCarried: [{ kind: "skill", value: "gone", reason: "No skill named gone." }] },
    });

    expect(report).toEqual({ tookOver: { todos: 2, pins: 1 }, notMoved: { pins: 1 } });
    expect(append).toHaveBeenCalledTimes(1);
    expect(append.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: NEW,
      type: "position-taken-over",
      idempotencyKey: `position-taken-over:${NEW}`,
      data: { label: "release-writer", holder: PLAN.holderKey, movedTo: PLAN.movedTo },
    });
  });

  it("says loudly when the holder's pins could not be read at all", async () => {
    const report = await settle({
      plan: PLAN,
      newSessionKey: NEW,
      todos: 1,
      pins: { carried: 0, notCarried: [], unreadable: true },
    });

    expect(report).toEqual({ tookOver: { todos: 1, pins: 0 }, notMoved: { pins: "unreadable" } });
  });

  it("passes on the 64 KB warning when the copies took the pins past it", () => {
    const text = describePositionTakeOver({
      plan: PLAN,
      todos: 0,
      pins: { carried: 2, notCarried: [], warning: "The pins are now 70 KB." },
    });

    expect(text).toContain("The pins are now 70 KB.");
  });

  it("leaves notMoved out when everything came", async () => {
    const report = await settle({
      plan: PLAN,
      newSessionKey: NEW,
      todos: 0,
      pins: { carried: 0, notCarried: [] },
    });

    expect(report).toEqual({ tookOver: { todos: 0, pins: 0 } });
  });

  // The label has passed by then: a start undone now would leave the position empty.
  it.each([
    ["refuses", () => append.mockResolvedValue({ ok: false, error: "transcript file not found" })],
    ["throws", () => append.mockRejectedValue(new Error("disk full"))],
  ])("still reports when the entry write %s, and never throws", async (_case, arrange) => {
    arrange();
    await expect(
      settle({ plan: PLAN, newSessionKey: NEW, todos: 1, pins: { carried: 0, notCarried: [] } }),
    ).resolves.toEqual({ tookOver: { todos: 1, pins: 0 } });
  });
});
