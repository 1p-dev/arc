/**
 * Live voice and "Other people's use" through the real provider access seam (T-1207): over a credential store held
 * here, a voice account whose "Other people's use" is off serves no call from outside, per account, while another of
 * the provider's accounts that is on does; the operator's own call is served on it. No seam is faked.
 */
import { describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { type ProviderAccessDeps, providerAccessDepsForStore } from "../agents/providers/provider-access.js";
import { runInTurnUseScope } from "../agents/turn-use-scope.js";
import { voiceCallTurnContext } from "./call-turn-context.js";
import {
  connectedVoiceProviders,
  liveCallUse,
  resolveVoiceCallConnections,
  resolveVoiceConnection,
} from "./connection.js";

// Inert fixture values, never real keys.
const OFF_KEY = "fixture-elevenlabs-off-key"; // secret-scan-ok: inert fixture
const ON_KEY = "fixture-elevenlabs-on-key"; // secret-scan-ok: inert fixture
const OPENAI_KEY = "fixture-openai-key"; // secret-scan-ok: inert fixture
const OFF = { allowed: false, by: "operator", at: "2026-12-07T09:00:00.000Z" };

const OUTSIDE = { outside: true, unattended: false };
const INSIDE = { outside: false, unattended: false };

function deps(profiles: AuthProfileStore["profiles"], othersOff: string[]): ProviderAccessDeps {
  const store = {
    version: 1,
    profiles,
    othersUse: Object.fromEntries(othersOff.map((id) => [id, OFF])),
  } as AuthProfileStore;
  return { ...providerAccessDepsForStore(store), providerRow: () => undefined };
}

const elevenOnlyOff = () =>
  deps(
    {
      "elevenlabs:main": { type: "api_key", provider: "elevenlabs", key: OFF_KEY },
      "openai:main": { type: "api_key", provider: "openai", key: OPENAI_KEY },
    },
    ["elevenlabs:main"],
  );

describe("live voice accounts and Other people's use, on the real seam (T-1207)", () => {
  // The caller may be the outsider, so the sentence gives the reason only (T-1207 Done Gate); `profileId` names the
  // account for the operator's log.
  it("refuses a call from outside on the account that is off for others, with the reason only", async () => {
    const call = resolveVoiceCallConnections(
      {
        sttProvider: "openai",
        ttsProvider: "elevenlabs",
        sttUse: liveCallUse(false),
        ttsUse: liveCallUse(false),
        turnContext: OUTSIDE,
      },
      elevenOnlyOff(),
    );
    await expect(call).rejects.toMatchObject({ provider: "elevenlabs", reason: "not-for-others" });
    await expect(call).rejects.toThrow("This isn't used for other people's chats.");
    await expect(call).rejects.toThrow(/^(?![\s\S]*(elevenlabs|turn it on))/i);
  });

  it("serves the operator's own call on the same account", async () => {
    const connections = await resolveVoiceCallConnections(
      {
        sttProvider: "openai",
        ttsProvider: "elevenlabs",
        sttUse: liveCallUse(false),
        ttsUse: liveCallUse(false),
        turnContext: voiceCallTurnContext({
          startedByOrigin: "operator",
          transport: "browser",
          sessionKey: "agent:main:main",
        }),
      },
      elevenOnlyOff(),
    );
    expect(connections.tts?.apiKey).toBe(OFF_KEY);
    expect(connections.stt?.apiKey).toBe(OPENAI_KEY);
  });

  it("serves a call from outside on another account of the provider that is on", async () => {
    const both = deps(
      {
        "elevenlabs:main": { type: "api_key", provider: "elevenlabs", key: OFF_KEY },
        "elevenlabs:shared": { type: "api_key", provider: "elevenlabs", key: ON_KEY },
      },
      ["elevenlabs:main"],
    );
    const connection = await resolveVoiceConnection("elevenlabs", { turnContext: OUTSIDE }, both);
    expect(connection.apiKey).toBe(ON_KEY);
    expect(connection.profileId).toBe("elevenlabs:shared");
  });

  it("judges a call with no turn passed and no run as unknown: outside", async () => {
    await expect(resolveVoiceConnection("elevenlabs", {}, elevenOnlyOff())).rejects.toMatchObject({
      reason: "not-for-others",
    });
  });

  it("never lets a call inside an outsider's run widen it to inside", async () => {
    await runInTurnUseScope(OUTSIDE, async () => {
      await expect(
        resolveVoiceConnection("elevenlabs", { turnContext: INSIDE }, elevenOnlyOff()),
      ).rejects.toMatchObject({
        reason: "not-for-others",
      });
    });
  });

  it("leaves the refused provider out of what a call from outside may choose, and keeps it for the operator", () => {
    expect(connectedVoiceProviders({ turnContext: OUTSIDE }, elevenOnlyOff())).toEqual(["openai"]);
    expect(connectedVoiceProviders({ turnContext: INSIDE }, elevenOnlyOff())).toContain("elevenlabs");
  });
});
