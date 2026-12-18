/**
 * Live voice and "Other people's use" (T-1207): a call is judged by who started it and who speaks on it
 * (`voiceCallTurnContext`), and a voice account off for other people serves no call from outside, per account, while
 * the operator's own call is served. The seam is faked by turn (`turnAwareProviderAccessModule`).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { stricterTurnUseContext, voiceAskOrigin, voiceCallTurnContext } from "./call-turn-context.js";
import {
  connectedVoiceProviders,
  resolveVoiceCallConnections,
  liveCallUse,
  VoiceConnectionError,
  voiceConnectionStatuses,
} from "./connection.js";

const seam = vi.hoisted(() => ({
  othersOff: new Set<string>(),
  notConnected: new Set<string>(),
  judged: [] as Array<{ provider: string; outside: boolean }>,
}));
vi.mock("../agents/providers/provider-access.js", async (importOriginal) =>
  (await import("../test-utils/provider-access-fake.js")).turnAwareProviderAccessModule(await importOriginal(), seam),
);

const OUTSIDE = { outside: true, unattended: false };
const INSIDE = { outside: false, unattended: false };

beforeEach(() => {
  seam.othersOff.clear();
  seam.notConnected.clear();
  seam.judged.length = 0;
});

describe("the turn a live call is (T-1207)", () => {
  it("is outside for a call an API client started, and for a phone leg whoever started it", () => {
    expect(
      voiceCallTurnContext({ startedByOrigin: "api", transport: "browser", sessionKey: "agent:main:main" }).outside,
    ).toBe(true);
    expect(
      voiceCallTurnContext({ startedByOrigin: "operator", transport: "telephony", sessionKey: "agent:main:main" })
        .outside,
    ).toBe(true);
    expect(voiceAskOrigin({ startedByOrigin: "operator", transport: "telephony" })).toBe("phone");
  });

  it("is inside for the operator's own call in their own chat", () => {
    expect(
      voiceCallTurnContext({ startedByOrigin: "operator", transport: "browser", sessionKey: "agent:main:main" }),
    ).toMatchObject(INSIDE);
  });

  it("is an unknown turn, outside, when no call is registered (a tunnel start the gateway never recorded)", () => {
    expect(voiceCallTurnContext(undefined)).toEqual(OUTSIDE);
  });

  it("never widens on a reconnect: the stricter of the two turns", () => {
    expect(stricterTurnUseContext(INSIDE, OUTSIDE)).toEqual(OUTSIDE);
    expect(stricterTurnUseContext(INSIDE, { outside: false, unattended: true })).toEqual({
      outside: false,
      unattended: true,
    });
  });
});

describe("live voice accounts in a turn from outside (T-1207)", () => {
  it("refuses a call from outside on the account that is off for others, naming it", async () => {
    seam.othersOff.add("elevenlabs");
    const call = resolveVoiceCallConnections({
      sttProvider: "openai",
      ttsProvider: "elevenlabs",
      sttUse: liveCallUse(false),
      ttsUse: liveCallUse(false),
      turnContext: OUTSIDE,
    });
    await expect(call).rejects.toBeInstanceOf(VoiceConnectionError);
    await expect(call).rejects.toMatchObject({
      provider: "elevenlabs",
      reason: "not-for-others",
      profileId: "elevenlabs:main",
      message: expect.stringContaining("not used for other people's work"),
    });
  });

  it("serves the operator's own call on the same accounts", async () => {
    seam.othersOff.add("elevenlabs");
    const connections = await resolveVoiceCallConnections({
      sttProvider: "openai",
      ttsProvider: "elevenlabs",
      sttUse: liveCallUse(false),
      ttsUse: liveCallUse(false),
      turnContext: INSIDE,
    });
    expect(connections.tts?.provider).toBe("elevenlabs");
    expect(connections.stt?.provider).toBe("openai");
    expect(seam.judged.filter((entry) => entry.outside)).toEqual([]);
  });

  it("leaves an account off for others out of the providers a call from outside may choose, so the list moves on", () => {
    seam.othersOff.add("elevenlabs");
    expect(connectedVoiceProviders({ turnContext: OUTSIDE })).not.toContain("elevenlabs");
    expect(connectedVoiceProviders({ turnContext: INSIDE })).toContain("elevenlabs");
  });

  it("tells the Voice pages why, with the refusal naming the account", () => {
    seam.othersOff.add("elevenlabs");
    const status = voiceConnectionStatuses({ turnContext: OUTSIDE }).find((entry) => entry.provider === "elevenlabs");
    expect(status).toMatchObject({ connected: false, reason: "not-for-others" });
    expect(status && "message" in status ? status.message : "").toContain("elevenlabs (main)");
  });
});
