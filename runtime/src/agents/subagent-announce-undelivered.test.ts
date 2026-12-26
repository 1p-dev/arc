import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ loadSessionEntry: vi.fn(), recordPassiveSystemEntry: vi.fn() }));
vi.mock("../gateway/session-utils.lookup.js", () => ({ loadSessionEntry: mocks.loadSessionEntry }));
vi.mock("./session-input/passive-entry.js", () => ({ recordPassiveSystemEntry: mocks.recordPassiveSystemEntry }));

const { noteUndeliveredAnnounce } = await import("./subagent-announce-undelivered.js");

const item = {
  announceId: "v1:agent:main:subagent:helper:run-1",
  prompt: "the helper's findings",
  summaryLine: "look something up",
  enqueuedAt: 1,
  sessionKey: "agent:main:aa:chat",
  sourceSessionKey: "agent:main:subagent:helper",
};

async function lineFor(droppedCount = 0): Promise<{ text: string; idempotencyKey: string }> {
  await noteUndeliveredAnnounce(item, droppedCount);
  expect(mocks.recordPassiveSystemEntry).toHaveBeenCalledTimes(1);
  return mocks.recordPassiveSystemEntry.mock.calls[0]?.[0];
}

describe("the line about a result that is no longer retried", () => {
  beforeEach(() => {
    mocks.loadSessionEntry.mockReset().mockReturnValue({ entry: { sessionId: "helper", title: "Flight prices" } });
    mocks.recordPassiveSystemEntry.mockReset().mockResolvedValue("recorded");
  });

  it("names the helper by its chat's title and points to that chat", async () => {
    const line = await lineFor();

    expect(line.text).toBe(
      `The result of the helper "Flight prices" could not be delivered to this chat and will not be retried. Open the helper's chat to read it.`,
    );
    expect(line.idempotencyKey).toBe("announce:v1:agent:main:subagent:helper:run-1:undelivered");
  });

  it("names the task, and points nowhere, when the helper's chat is gone", async () => {
    mocks.loadSessionEntry.mockReturnValue({ entry: undefined });

    expect((await lineFor()).text).toBe(
      `The result of the helper "look something up" could not be delivered to this chat and will not be retried.`,
    );
  });

  it("is still written when the helper's chat cannot be read", async () => {
    mocks.loadSessionEntry.mockImplementation(() => {
      throw new Error("store unavailable");
    });

    expect((await lineFor()).text).toContain(`"look something up"`);
  });

  it("says how many results the full queue dropped", async () => {
    expect((await lineFor(3)).text).toMatch(/ Earlier results dropped from the full queue: 3\.$/);
  });
});
