import { beforeEach, describe, expect, it, vi } from "vitest";
import { currentTurnUseScope } from "../../../../src/agents/turn-use-scope.js";
import type { PlayerOneConfig } from "../../../../src/config/config.js";

// Discord's audio preflight transcribes a guild voice note before its run, to see whether the bot was named (T-1207,
// T-1207-discord-audio-preflight-no-turn). It runs in the message's own turn, read by the core's reader as the run
// will read it, so the account that transcribes it is judged by that turn, never as no turn at all.
const seen = vi.hoisted(() => ({ turns: [] as unknown[] }));

vi.mock("./preflight-audio.runtime.js", () => ({
  transcribeFirstAudio: async () => {
    seen.turns.push(currentTurnUseScope() ?? null);
    return "hey bot";
  },
}));

const { resolveDiscordPreflightAudioMentionContext } = await import("./preflight-audio.js");

const OWNER_ID = "1000001";
const CONTACT_ID = "2000002";
const CFG = {
  channels: { discord: { token: "d" } },
  commands: { ownerAllowFrom: [`discord:${OWNER_ID}`] },
} as unknown as PlayerOneConfig;

function preflight(senderId: string) {
  return resolveDiscordPreflightAudioMentionContext({
    message: { attachments: [{ content_type: "audio/ogg", url: "https://cdn.example.test/voice.ogg" }], content: "" },
    isDirectMessage: false,
    shouldRequireMention: true,
    mentionRegexes: [/bot/i],
    cfg: CFG,
    turn: { sessionKey: "agent:main:discord:channel:555", senderId },
  });
}

// The turn also carries the pool the guild session's chat pays from, read as its run reads it; nothing here sets a
// session, agent or project pool, so it is Default.
const OUTSIDE_ON_DEFAULT = { unattended: false, outside: true, poolId: "default" };

beforeEach(() => {
  seen.turns = [];
});

describe("Discord's audio preflight transcribes in its message's turn (T-1207)", () => {
  it("a contact's guild voice note is transcribed as an outsider's turn", async () => {
    await expect(preflight(CONTACT_ID)).resolves.toMatchObject({ transcript: "hey bot" });
    expect(seen.turns).toEqual([OUTSIDE_ON_DEFAULT]);
  });

  it("the owner's guild voice note is outside too: a shared chat passes no inside origin on, as its run reads it", async () => {
    await preflight(OWNER_ID);
    expect(seen.turns).toEqual([OUTSIDE_ON_DEFAULT]);
  });
});
