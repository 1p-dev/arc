import { afterEach, describe, expect, it, vi } from "vitest";
import { HAND_OVER_MAX_MS, TurnMessages } from "./turn-messages.js";

/** The order in which messages reach a harness session's turn, from the time that turn is still being set up. */

const KEY = "agent:claude:acp:turn-messages";

function message(name: string, log: string[], taken: boolean | Promise<boolean> = true) {
  return {
    join: vi.fn(async () => {
      log.push(name);
      return await taken;
    }),
    onJoined: vi.fn(),
  };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

afterEach(() => {
  vi.useRealTimers();
});

describe("messages that wait for a turn being set up", () => {
  it("are offered once the turn takes messages, in the order they were sent, ahead of a later one", async () => {
    const messages = new TurnMessages();
    const log: string[] = [];
    const turn = messages.beginTurn(KEY);
    expect(messages.isSettingUp(KEY)).toBe(true);
    const first = message("first", log);
    const second = message("second", log);
    const firstWaits = messages.wait(KEY, first);
    const secondWaits = messages.wait(KEY, second);
    const later = messages.afterWaiting(KEY).then((itsPlace) => log.push(`later ${itsPlace}`));
    await settle();
    expect(log).toEqual([]);

    turn.open();
    await Promise.all([firstWaits.joined, secondWaits.joined, later]);

    expect(messages.isSettingUp(KEY)).toBe(false);
    expect(log).toEqual(["first", "second", "later true"]);
    expect(first.onJoined).toHaveBeenCalledTimes(1);
    expect(await firstWaits.takeTurn()).toBe(false);
  });

  it("hold nothing back when none waits", async () => {
    const messages = new TurnMessages();
    expect(await messages.afterWaiting(KEY)).toBe(true);
    messages.beginTurn(KEY);
    expect(await messages.afterWaiting(KEY)).toBe(true);
  });

  it("have a turn of their own when the turn does not take them, and the next one is still offered", async () => {
    const messages = new TurnMessages();
    const log: string[] = [];
    const turn = messages.beginTurn(KEY);
    const refused = message("refused", log, false);
    const onRefused = vi.fn();
    const refusedWaits = messages.wait(KEY, refused, onRefused);
    const nextWaits = messages.wait(KEY, message("next", log));

    turn.open();
    await nextWaits.joined;

    expect(log).toEqual(["refused", "next"]);
    expect(onRefused).toHaveBeenCalledTimes(1);
    expect(refused.onJoined).not.toHaveBeenCalled();
    expect(await refusedWaits.takeTurn()).toBe(true);
  });

  it("have a turn of their own when the turn ends before it takes messages", async () => {
    const messages = new TurnMessages();
    const waitingMessage = message("waiting", []);
    const turn = messages.beginTurn(KEY);
    const waits = messages.wait(KEY, waitingMessage);
    turn.end();

    expect(await waits.takeTurn()).toBe(true);
    expect(waitingMessage.join).not.toHaveBeenCalled();
    // A late word from the turn that ended opens nothing for the next one.
    messages.beginTurn(KEY);
    turn.open();
    expect(messages.isSettingUp(KEY)).toBe(true);
  });

  it("are not offered once taken back", async () => {
    const messages = new TurnMessages();
    const takenBack = message("taken back", []);
    const turn = messages.beginTurn(KEY);
    messages.wait(KEY, takenBack).leave();
    turn.open();
    await settle();
    expect(takenBack.join).not.toHaveBeenCalled();
  });

  it("wait for the answer of the turn they were offered to before they take their own", async () => {
    const messages = new TurnMessages();
    let answer = (_taken: boolean) => {};
    const answered = new Promise<boolean>((resolve) => {
      answer = resolve;
    });
    const turn = messages.beginTurn(KEY);
    const waits = messages.wait(KEY, message("offered", [], answered));
    turn.open();
    await settle();
    turn.end();
    const ownTurn = waits.takeTurn();
    answer(true);
    expect(await ownTurn).toBe(false);
  });

  it("keep a later message no longer than the bound: one that never gets an answer closes the turn to nothing", async () => {
    vi.useFakeTimers();
    const messages = new TurnMessages();
    const turn = messages.beginTurn(KEY);
    messages.wait(KEY, message("no answer", [], new Promise<boolean>(() => {})));
    turn.open();
    const later = vi.fn();
    void messages.afterWaiting(KEY).then(later);
    await vi.advanceTimersByTimeAsync(HAND_OVER_MAX_MS - 1);
    expect(later).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(later).toHaveBeenCalledWith(true);
  });
});
