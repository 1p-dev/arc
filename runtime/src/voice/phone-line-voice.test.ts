/**
 * A self-hosted phone line and "Other people's use" (T-1207; Mai, D-1206 11:50): a call whose listening or speaking
 * has no account on for callers is refused at its start, and the operator gets one notice naming the accounts for each
 * direction. A provider that is merely not connected changes nothing here.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderAccessStatus } from "../agents/providers/provider-access.js";
import {
  CALLER_TURN_CONTEXT,
  phoneLineVoiceRefusal,
  type PhoneLineVoiceDeps,
  resetPhoneLineVoiceNotices,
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

beforeEach(() => {
  resetPhoneLineVoiceNotices();
});

describe("a phone line's call start (T-1207)", () => {
  it("judges every caller as outside and attended", () => {
    expect(CALLER_TURN_CONTEXT).toEqual({ outside: true, unattended: false });
  });

  it("takes the call when an account callers may use can listen and one can speak", () => {
    const { value, notify, status } = deps({ off: new Set(["elevenlabs"]) });
    expect(phoneLineVoiceRefusal({ cfg, listeningProvider: "openai", speaking: true }, value)).toEqual({
      refused: false,
    });
    expect(notify).not.toHaveBeenCalled();
    // Every account read is read for the caller's turn.
    for (const [params] of status.mock.calls) {
      expect(params.turnContext).toBe(CALLER_TURN_CONTEXT);
    }
  });

  it("refuses the call when no account may speak for callers, naming each to turn on", () => {
    const { value } = deps({ off: new Set(["elevenlabs", "openai"]) });
    const answer = phoneLineVoiceRefusal({ cfg, speaking: true }, value);
    expect(answer.refused).toBe(true);
    if (answer.refused) {
      expect(answer.speaking).toHaveLength(2);
      expect(answer.notice).toContain("To speak, turn on one of these for other people's use");
      expect(answer.notice).toContain("openai (main)");
      expect(answer.notice).toContain("elevenlabs (main)");
    }
  });

  it("refuses the call when listening may not run for callers, though a voice may speak", () => {
    const { value } = deps({ off: new Set(["openai"]) });
    const answer = phoneLineVoiceRefusal({ cfg, listeningProvider: "openai", speaking: true }, value);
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
    phoneLineVoiceRefusal({ cfg, listeningProvider: "openai", speaking: true }, value);
    phoneLineVoiceRefusal({ cfg, listeningProvider: "openai", speaking: true }, value);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]?.[0]).toContain("A call to the phone line was refused");
  });

  it("changes nothing for a provider that is not connected at all", () => {
    const { value, notify } = deps({ off: new Set(), notConnected: new Set(["openai", "elevenlabs"]) });
    expect(phoneLineVoiceRefusal({ cfg, listeningProvider: "openai", speaking: true }, value)).toEqual({
      refused: false,
    });
    expect(notify).not.toHaveBeenCalled();
  });
});
