import { beforeEach, describe, expect, it } from "vitest";
import { chatMeaningPace, noteChatMeaningRound, PACE_WINDOW_MS, resetChatMeaningPaceForTests } from "./pace.js";

/**
 * The back-fill's pace for the "Search chats by meaning" page's time left: measured from the rounds that followed on
 * from one with more to do, never from the job's cadence, and robust to the round the switch starts beside the
 * scheduled one.
 */

const MODEL = "gemini/gemini-embedding-2@768";
const MIN = 60_000;
const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);

const full = (at: number, embedded = 64) => noteChatMeaningRound(MODEL, { at, embedded, worked: true, more: true });

beforeEach(() => resetChatMeaningPaceForTests());

describe("the back-fill's pace", () => {
  it("is the units a minute of rounds that follow on from each other, once two pairs agree", () => {
    full(T0);
    full(T0 + MIN);
    expect(chatMeaningPace(MODEL, T0 + MIN).perMinute).toBeUndefined();
    full(T0 + 2 * MIN);
    expect(chatMeaningPace(MODEL, T0 + 2 * MIN).perMinute).toBe(64);
  });

  it("is not thrown by the round the switch starts seconds before a scheduled one", () => {
    full(T0);
    full(T0 + 5_000);
    full(T0 + 65_000);
    expect(chatMeaningPace(MODEL, T0 + 65_000).perMinute).toBe(64);
  });

  it("measures nothing across a stop: a round that could not work, and the one after it", () => {
    full(T0);
    noteChatMeaningRound(MODEL, { at: T0 + MIN, embedded: 0, worked: false, more: false });
    full(T0 + 6 * MIN);
    full(T0 + 7 * MIN);
    expect(chatMeaningPace(MODEL, T0 + 7 * MIN).perMinute).toBeUndefined();
    full(T0 + 8 * MIN, 60);
    expect(chatMeaningPace(MODEL, T0 + 8 * MIN).perMinute).toBe(60);
  });

  it("looks only at the last few minutes", () => {
    full(T0);
    full(T0 + MIN);
    full(T0 + 2 * MIN);
    expect(chatMeaningPace(MODEL, T0 + 2 * MIN + PACE_WINDOW_MS).perMinute).toBeUndefined();
  });

  it("keeps when the last vectors were stored, and starts again on another model", () => {
    full(T0);
    noteChatMeaningRound(MODEL, { at: T0 + MIN, embedded: 7, worked: true, more: false });
    noteChatMeaningRound(MODEL, { at: T0 + 2 * MIN, embedded: 0, worked: true, more: false });
    expect(chatMeaningPace(MODEL, T0 + 2 * MIN).lastEmbeddedAt).toBe(T0 + MIN);
    noteChatMeaningRound("openai/text-embedding-3-small", { at: T0 + 3 * MIN, embedded: 0, worked: false, more: false });
    expect(chatMeaningPace(MODEL, T0 + 3 * MIN)).toEqual({});
    expect(chatMeaningPace("openai/text-embedding-3-small", T0 + 3 * MIN)).toEqual({});
  });
});
