/**
 * A self-hosted phone line and "Other people's use" (T-1207; Mai, D-1206 11:50): a call whose listening or speaking
 * has no account on for callers is refused at its start, and the operator gets one notice naming the accounts for each
 * direction. A provider that is merely not connected changes nothing here.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderAccessStatus } from "../agents/providers/provider-access.js";
import { currentTurnUseScope, runInTurnUseScope } from "../agents/turn-use-scope.js";
import {
  CALLER_TURN_CONTEXT,
  callerTurnContext,
  phoneLineVoiceLack,
  phoneLineVoiceRefusal,
  type PhoneLineVoiceDeps,
  resetPhoneLineVoiceNotices,
  runInPhoneLineTurn,
} from "./phone-line-voice.js";

const refused = (provider: string): ProviderAccessStatus => ({
  ok: false,
  provider,
  reason: "not-for-others",
  profileId: `${provider}:main`,
  refusal: "not_for_others",
  message: `${provider} (main) is not used for other people's work. Turn it on in its account window.`,
});
const served = (provider: string): ProviderAccessStatus => ({ ok: true, provider, profileId: `${provider}:main` });

function deps(
  state: { off: Set<string>; notConnected?: Set<string> },
  notify = vi.fn(async (_message: string): Promise<unknown> => undefined),
) {
  const statusOf = (provider: string): ProviderAccessStatus =>
    state.notConnected?.has(provider)
      ? { ok: false, provider, reason: "not-connected" }
      : state.off.has(provider)
        ? refused(provider)
        : served(provider);
  const status = vi.fn<PhoneLineVoiceDeps["status"]>(({ provider }) => statusOf(provider));
  const value: PhoneLineVoiceDeps = {
    status,
    speech: () => {
      const capable = ["openai", "elevenlabs"];
      return {
        serving: capable.filter((provider) => statusOf(provider).ok),
        callCapableConnections: capable,
      };
    },
    notify,
  };
  return { value, notify, status };
}

const cfg = {};
const LINE = "+442079460000";

beforeEach(() => {
  resetPhoneLineVoiceNotices();
});

describe("a phone line's call start (T-1207)", () => {
  it("judges every caller as outside and attended", () => {
    expect(CALLER_TURN_CONTEXT).toEqual({ outside: true, unattended: false });
  });

  it("takes the call when an account callers may use can listen and one can speak", () => {
    const { value, notify, status } = deps({ off: new Set(["elevenlabs"]) });
    expect(phoneLineVoiceRefusal({ line: LINE, cfg, listeningProvider: "openai", speaking: true }, value)).toEqual({
      refused: false,
    });
    expect(notify).not.toHaveBeenCalled();
    // Every account read is read for the caller's turn.
    for (const [params] of status.mock.calls) {
      expect(params.turnContext).toEqual(callerTurnContext());
    }
  });

  it("refuses the call when no account may speak for callers, naming each to turn on", () => {
    const { value } = deps({ off: new Set(["elevenlabs", "openai"]) });
    const answer = phoneLineVoiceRefusal({ line: LINE, cfg, speaking: true }, value);
    expect(answer.refused).toBe(true);
    if (answer.refused) {
      expect(answer.speaking).toHaveLength(2);
      expect(answer.notice).toContain("To speak, turn on one of these:");
      expect(answer.notice).toContain("openai (main)");
      expect(answer.notice).toContain("elevenlabs (main)");
    }
  });

  it("refuses the call when listening may not run for callers, though a voice may speak", () => {
    const { value } = deps({ off: new Set(["openai"]) });
    const answer = phoneLineVoiceRefusal({ line: LINE, cfg, listeningProvider: "openai", speaking: true }, value);
    expect(answer.refused).toBe(true);
    if (answer.refused) {
      expect(answer.listening).toEqual([expect.stringContaining("openai (main)")]);
      expect(answer.speaking).toEqual([]);
      expect(answer.notice).toContain("To listen, turn on one of these");
      expect(answer.notice).not.toContain("To speak");
    }
  });

  it("rings the operator's notice once for the same accounts, however many calls are refused", () => {
    const { value, notify } = deps({ off: new Set(["elevenlabs", "openai"]) });
    phoneLineVoiceRefusal({ line: LINE, cfg, listeningProvider: "openai", speaking: true }, value);
    phoneLineVoiceRefusal({ line: LINE, cfg, listeningProvider: "openai", speaking: true }, value);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]?.[0]).toContain(
      `The phone line ${LINE} can't take or make calls from its account pool "default"`,
    );
  });

  it("names the project and both ways to change the pool, for a line that names none", () => {
    const { value } = deps({ off: new Set(["openai"]) });
    const project = { id: "p-1", name: "Website" };
    const answer = phoneLineVoiceRefusal(
      { line: LINE, cfg, listeningProvider: "openai", speaking: false, poolId: "studio", project },
      value,
    );
    expect(answer).toMatchObject({ refused: true, pool: "studio", project: "Website" });
    if (answer.refused) {
      expect(answer.notice).toContain("(Website)");
      expect(answer.notice).toContain("the project's Account pools");
      expect(answer.notice).toContain("responsePoolId");
    }
  });

  it("changes nothing for a provider that is not connected at all", () => {
    const { value, notify } = deps({ off: new Set(), notConnected: new Set(["openai", "elevenlabs"]) });
    expect(phoneLineVoiceRefusal({ line: LINE, cfg, listeningProvider: "openai", speaking: true }, value)).toEqual({
      refused: false,
    });
    expect(notify).not.toHaveBeenCalled();
  });
});

describe("a phone line's own account pool and its voice", () => {
  const needs = { line: LINE, cfg, listeningProvider: "openai", speaking: true, poolId: "reception" };

  it("reads listening and speech in the line's pool, at the call's start and once it has connected", () => {
    const { value, status } = deps({ off: new Set() });
    const speech = vi.fn(value.speech);
    expect(phoneLineVoiceRefusal(needs, { ...value, speech })).toEqual({ refused: false });
    expect(phoneLineVoiceLack(needs, { ...value, speech })).toBeUndefined();
    const turns = [
      ...status.mock.calls.map(([params]) => params.turnContext),
      ...speech.mock.calls.map(([, turn]) => turn),
    ];
    expect(turns).toHaveLength(4);
    for (const turn of turns) {
      expect(turn).toEqual({ ...CALLER_TURN_CONTEXT, poolId: "reception" });
    }
  });

  it("says what the pool can't do, whatever the reason", () => {
    const { value } = deps({ off: new Set(), notConnected: new Set(["openai", "elevenlabs"]) });
    expect(phoneLineVoiceLack(needs, value)).toMatch(
      /can listen to calls now\..*No account in the pool can speak on calls now/,
    );
    expect(phoneLineVoiceLack({ ...needs, speaking: false }, value)).not.toContain("speak");
  });
});

describe("the turn a phone line pays in", () => {
  it("is the line's own inside an agent's run: its pool, always outside, unattended when the run is", () => {
    const run = { unattended: true, outside: false, poolId: "agents-chat" };
    const inRun = (poolId?: string) =>
      runInTurnUseScope(run, () => runInPhoneLineTurn(poolId, () => currentTurnUseScope()));
    expect(inRun("reception")).toEqual({ unattended: true, outside: true, poolId: "reception" });
    expect(inRun()).toEqual({ unattended: true, outside: true, poolId: "default" });
  });

  it("asks before a call in that turn, not in the run of the agent that places it", () => {
    const { value } = deps({ off: new Set() });
    let turn: unknown;
    const speech: PhoneLineVoiceDeps["speech"] = (config, turnContext) => {
      turn = currentTurnUseScope();
      return value.speech(config, turnContext);
    };
    runInTurnUseScope({ unattended: false, outside: false, poolId: "agents-chat" }, () =>
      phoneLineVoiceRefusal({ line: LINE, cfg, speaking: true, poolId: "reception" }, { ...value, speech }),
    );
    expect(turn).toEqual({ unattended: false, outside: true, poolId: "reception" });
  });
});
