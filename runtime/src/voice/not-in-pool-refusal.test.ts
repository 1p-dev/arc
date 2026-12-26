/**
 * A live call in a chat whose account pool holds none of the connected voice providers' accounts: whether the pool is
 * why no provider can serve (`voicePoolLackOf`, from the seam's structured reason and pool name), and what the call's
 * start then says: the chat's own pool for its own person, the reason only for an outsider, never an account.
 */
import { describe, expect, it } from "vitest";
import type { VoiceConnectionStatus } from "./connection.js";
import {
  voiceCallNotInPoolMessage,
  voiceCallOwnVoiceNotInPoolMessage,
  voicePoolLackOf,
} from "./not-in-pool-refusal.js";

const notInPool = (provider: string, poolName?: string): VoiceConnectionStatus => ({
  provider,
  connected: false,
  reason: "not-in-pool",
  message: `${provider} (API key) isn't in this chat's account pool.`,
  ...(poolName ? { poolName } : {}),
});

describe("voicePoolLackOf", () => {
  it("names the pool when no provider is connected and one is refused for the chat's pool", () => {
    expect(
      voicePoolLackOf([
        { provider: "openai", connected: false, reason: "not-connected", message: "OpenAI is not connected." },
        notInPool("elevenlabs", "G1"),
      ]),
    ).toEqual({ poolName: "G1" });
  });

  it("gives no pool name where the seam set none (an outsider's turn)", () => {
    expect(voicePoolLackOf([notInPool("elevenlabs"), notInPool("openai")])).toEqual({});
  });

  it("is undefined when a provider is connected, resting in the pool, switched off, or lacksKind", () => {
    expect(
      voicePoolLackOf([{ provider: "openai", connected: true, liveCalls: true }, notInPool("elevenlabs", "G1")]),
    ).toBe(undefined);
    expect(
      voicePoolLackOf([{ provider: "openai", connected: false, reason: "not-connected", message: "x" }]),
    ).toBeUndefined();
    // A resting account in the pool beside another provider outside the pool is not a missing voice account.
    expect(
      voicePoolLackOf([
        notInPool("elevenlabs", "G1"),
        {
          provider: "openai",
          connected: false,
          reason: "unavailable",
          message: "OpenAI has no account that can serve right now.",
        },
      ]),
    ).toBeUndefined();
    // A use switched off in the pool is not a missing voice account either.
    expect(
      voicePoolLackOf([
        {
          provider: "openai",
          connected: false,
          reason: "not-in-pool",
          message: "OpenAI isn't used for this in this chat's account pool, G1.",
          poolName: "G1",
          lacksKind: true,
        },
      ]),
    ).toBeUndefined();
  });
});

describe("voiceCallNotInPoolMessage", () => {
  it("names the chat's own pool for its own person, and gives an outsider the reason only", () => {
    expect(voiceCallNotInPoolMessage("G1")).toBe(
      "This chat's pool G1 has no voice account, so the call did not start. Switch the chat's pool, or add a voice account to G1.",
    );
    expect(voiceCallNotInPoolMessage(undefined)).toBe(
      "This chat's account pool has no voice account, so the call did not start.",
    );
  });
});

describe("voiceCallOwnVoiceNotInPoolMessage", () => {
  it("names the missing provider and the chat's pool for its own person, and gives an outsider the reason only", () => {
    expect(voiceCallOwnVoiceNotInPoolMessage("elevenlabs", "G1")).toBe(
      "This agent's own voice is on ElevenLabs, and this chat's pool G1 has no account for it, so the call did not start. Switch the chat's pool, or change the agent's voice.",
    );
    expect(voiceCallOwnVoiceNotInPoolMessage("elevenlabs", undefined)).toBe(
      "This agent's own voice can't speak in this chat's account pool, so the call did not start.",
    );
  });
});
