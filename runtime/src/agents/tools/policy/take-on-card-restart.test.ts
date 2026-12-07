/**
 * A restart never drops a waiting take-on card silently (the Arc lead, 7 Dec 2026, option (b) in arc-arc
 * `plans/turn-on-cards-dont-block/02-shape.md`): the waiting cards are kept in a small file, and on boot each one left
 * there is marked expired in the chat it sits in, its asking chat is told, and a Yes pressed on it later is refused
 * as expired. Nothing it asked for is done.
 *
 * Two steps (review of 118f3d7f72): on the boot path, before the gateway serves, only the file is read, each card is
 * seeded into the approval manager as expired, and the file is cleared; the chat entries and notes go out after the
 * gateway is up, not awaited by the boot and each bounded, so a note that never settles cannot hold the boot.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CARD_QUOTE_MAX_CHARS } from "./card-text.js";
import {
  forgetWaitingTakeOnCard,
  keepWaitingTakeOnCard,
  markTakeOnCardAnswered,
  readWaitingTakeOnCards,
  seedTakeOnCardsDroppedOnRestart,
  tellTakeOnCardsDroppedOnRestart,
  type WaitingTakeOnCard,
} from "./take-on-card-restart.js";

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "take-on-restart-"));
  file = path.join(dir, "take-on-cards.json");
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const CARD: WaitingTakeOnCard = {
  id: "card-1",
  sessionKey: "agent:main:main",
  cardSessionKey: "agent:main:main",
  line: 'Turn on "Use in Arc" for vendor-off (sign-in)?',
  expiresAtMs: Date.parse("2026-12-07T16:00:00.000Z"),
};

function sweepDeps(options: { outside?: boolean } = {}) {
  return {
    file,
    now: () => Date.parse("2026-12-07T15:40:00.000Z"),
    chatIsOutside: vi.fn(() => options.outside === true),
    recordEntry: vi.fn(async (_entry: { sessionKey: string; rollupKey: string; data: Record<string, unknown> }) => {}),
    deliverNote: vi.fn(async (_note: { sessionKey: string; idempotencyKey: string; input: { text: string } }) => {}),
    recordNote: vi.fn(async (_note: { sessionKey: string; text: string }) => {}),
    markExpired: vi.fn((_id: string, _expiredAtMs: number) => {}),
  };
}

/** Both steps, as the boot runs them. */
async function sweepTakeOnCardsAfterRestart(d: ReturnType<typeof sweepDeps>): Promise<void> {
  const dropped = await seedTakeOnCardsDroppedOnRestart(d);
  await tellTakeOnCardsDroppedOnRestart(dropped, d);
}

describe("waiting take-on cards across a restart", () => {
  it("keeps a card while it waits, and forgets it once answered", async () => {
    await keepWaitingTakeOnCard(CARD, { file });
    expect(await readWaitingTakeOnCards({ file })).toEqual([CARD]);
    await forgetWaitingTakeOnCard(CARD.id, { file });
    expect(await readWaitingTakeOnCards({ file })).toEqual([]);
  });

  it("writes the file only for its owner", async () => {
    await keepWaitingTakeOnCard(CARD, { file });
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  });

  it("on boot marks each card left expired in its chat, tells the asking chat, and refuses a later Yes", async () => {
    await keepWaitingTakeOnCard(CARD, { file });
    const d = sweepDeps();
    await sweepTakeOnCardsAfterRestart(d);

    expect(d.recordEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:main",
        rollupKey: "exec-approval:card-1",
        data: expect.objectContaining({ event: "expired", approvalId: "card-1", reason: "restarted" }),
      }),
    );
    expect(d.deliverNote).toHaveBeenCalledTimes(1);
    const note = d.deliverNote.mock.calls[0]![0];
    expect(note.sessionKey).toBe("agent:main:main");
    expect(note.idempotencyKey).toBe("take-on-card:card-1");
    expect(note.input.text).toMatch(/restarted/i);
    expect(note.input.text).toMatch(/nothing was changed/i);
    expect(note.input.text).toMatch(/ask again/i);
    expect(d.markExpired).toHaveBeenCalledWith("card-1", Date.parse("2026-12-07T15:40:00.000Z"));
    expect(await readWaitingTakeOnCards({ file })).toEqual([]);
  });

  it("records the note without waking a turn in a chat that is an outside party's own", async () => {
    await keepWaitingTakeOnCard(CARD, { file });
    const d = sweepDeps({ outside: true });
    await sweepTakeOnCardsAfterRestart(d);
    expect(d.deliverNote).not.toHaveBeenCalled();
    expect(d.recordNote).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: "agent:main:main" }));
  });

  it("marks the card in the operator's chat and tells the helper that asked, when they differ", async () => {
    await keepWaitingTakeOnCard({ ...CARD, sessionKey: "agent:helper:sub:1", cardSessionKey: "agent:main:main" }, { file });
    const d = sweepDeps();
    await sweepTakeOnCardsAfterRestart(d);
    expect(d.recordEntry).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: "agent:main:main" }));
    expect(d.deliverNote).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: "agent:helper:sub:1" }));
  });

  it("is done at once with no file, and reads a damaged file as no cards rather than failing the boot", async () => {
    const d = sweepDeps();
    await sweepTakeOnCardsAfterRestart(d);
    expect(d.recordEntry).not.toHaveBeenCalled();

    await fs.writeFile(file, "{ not json", "utf8");
    await sweepTakeOnCardsAfterRestart(d);
    expect(d.recordEntry).not.toHaveBeenCalled();
  });

  it("never says 'nothing was changed' for a card answered before the restart: its work may have run", async () => {
    await keepWaitingTakeOnCard(CARD, { file });
    // The yes arrived and the work started; the gateway died before the card was forgotten.
    await markTakeOnCardAnswered(CARD.id, { file });
    const d = sweepDeps();
    await sweepTakeOnCardsAfterRestart(d);
    const text = d.deliverNote.mock.calls[0]![0].input.text;
    expect(text).not.toMatch(/nothing was changed/i);
    expect(text).toMatch(/may have been applied/i);
    expect(text).toMatch(/check/i);
    // An answered card is not expired on the card: its answer stands.
    expect(d.markExpired).not.toHaveBeenCalled();
    expect(await readWaitingTakeOnCards({ file })).toEqual([]);
  });

  it("loses no card when many are kept at once", async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `card-${i}`);
    await Promise.all(ids.map((id) => keepWaitingTakeOnCard({ ...CARD, id }, { file })));
    expect((await readWaitingTakeOnCards({ file })).map((card) => card.id).toSorted()).toEqual(ids.toSorted());
    await Promise.all(ids.slice(0, 6).map((id) => forgetWaitingTakeOnCard(id, { file })));
    expect((await readWaitingTakeOnCards({ file })).map((card) => card.id).toSorted()).toEqual(ids.slice(6).toSorted());
  });

  it("cuts a long card line in the note to the card quote limit", async () => {
    await keepWaitingTakeOnCard({ ...CARD, line: "x".repeat(10_000) }, { file });
    const d = sweepDeps();
    await sweepTakeOnCardsAfterRestart(d);
    expect(d.deliverNote.mock.calls[0]![0].input.text.length).toBeLessThan(CARD_QUOTE_MAX_CHARS + 400);
  });

  it("one card whose note fails does not stop the others", async () => {
    await keepWaitingTakeOnCard(CARD, { file });
    await keepWaitingTakeOnCard({ ...CARD, id: "card-2" }, { file });
    const d = sweepDeps();
    d.deliverNote.mockRejectedValueOnce(new Error("queue down"));
    await sweepTakeOnCardsAfterRestart(d);
    expect(d.markExpired).toHaveBeenCalledTimes(2);
    expect(d.deliverNote).toHaveBeenCalledTimes(2);
  });

  it("seeds and clears on the boot path even when a note would never settle, and the notes are bounded", async () => {
    await keepWaitingTakeOnCard(CARD, { file });
    const d = sweepDeps();
    d.deliverNote.mockImplementation(() => new Promise<void>(() => {}));
    d.recordEntry.mockImplementation(() => new Promise<void>(() => {}));

    // The boot path does no chat work at all.
    const dropped = await seedTakeOnCardsDroppedOnRestart(d);
    expect(dropped.map((card) => card.id)).toEqual(["card-1"]);
    expect(d.markExpired).toHaveBeenCalledWith("card-1", Date.parse("2026-12-07T15:40:00.000Z"));
    expect(await readWaitingTakeOnCards({ file })).toEqual([]);
    expect(d.deliverNote).not.toHaveBeenCalled();
    expect(d.recordEntry).not.toHaveBeenCalled();

    // After the gateway is up, a note that hangs is given up on, and the tell still returns.
    vi.useFakeTimers();
    try {
      const told = tellTakeOnCardsDroppedOnRestart(dropped, { ...d, timeoutMs: 5_000 });
      await vi.advanceTimersByTimeAsync(5_001);
      await expect(told).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("never rejects, since the boot does not await it: every dep that throws, at once or later, is caught", async () => {
    await keepWaitingTakeOnCard(CARD, { file });
    await keepWaitingTakeOnCard({ ...CARD, id: "card-2" }, { file });
    const d = sweepDeps();
    const dropped = await seedTakeOnCardsDroppedOnRestart(d);
    d.chatIsOutside.mockImplementation(() => {
      throw new Error("store unreadable");
    });
    d.recordEntry.mockImplementation(() => {
      throw new Error("thrown at once");
    });
    d.deliverNote.mockRejectedValue(new Error("queue down"));
    d.recordNote.mockRejectedValue(new Error("lane closed"));
    await expect(tellTakeOnCardsDroppedOnRestart(dropped, d)).resolves.toBeUndefined();
    // Both cards were tried: one failure does not stop the next.
    expect(d.recordEntry).toHaveBeenCalledTimes(2);
  });
});

