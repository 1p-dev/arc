/**
 * Who reads a refusal decides its words (T-1207 Done Gate, "Other people's use"): an outsider's turn, or an unknown
 * one, is told the reason only, never the account, its key or "turn it on"; the operator's own turn, an unattended job
 * of theirs and a call for no turn (`OUTSIDE_ANY_TURN`: a screen, a probe) keep the account's name and its switch.
 */
import { describe, expect, it } from "vitest";
import { type AccountUseRefusalReason, accountUseRefusalSentence } from "../../canon/account-use.js";
import { decideAvailabilityVerdict } from "../../canon/availability-verdict.js";
import { OUTSIDE_ANY_TURN, runInTurnUseScope } from "../turn-use-scope.js";
import { type AccountUseStore, accountUseRefusalMessage } from "./account-use-refusal.js";

const REASONS: readonly AccountUseRefusalReason[] = ["not_used_in_arc", "not_for_unattended", "not_for_others"];
const OUTSIDER_WORDS: Readonly<Record<AccountUseRefusalReason, string>> = {
  not_used_in_arc: "This isn't available.",
  not_for_unattended: "This isn't used for unattended work.",
  not_for_others: "This isn't used for other people's chats.",
};
const NAME = "Claude (work)";

const STORE: AccountUseStore = {
  profiles: { "anthropic:work": { type: "api_key", provider: "anthropic", key: "fixture-key" } }, // secret-scan-ok: inert fixture
} as unknown as AccountUseStore;

function leaksNothing(text: string): void {
  expect(text).not.toMatch(/work\)|anthropic|Claude|fixture-key|[Tt]urn it on|account window/);
}

describe("the refusal sentence, by who reads it", () => {
  it("tells an outsider the reason only, one sentence per reason", () => {
    for (const reason of REASONS) {
      const text = accountUseRefusalSentence(reason, NAME, { outside: true });
      expect(text).toBe(OUTSIDER_WORDS[reason]);
      leaksNothing(text);
    }
  });

  it("names the account and its switch to the operator, as before", () => {
    for (const audience of [undefined, {}, { outside: false }]) {
      expect(accountUseRefusalSentence("not_for_others", NAME, audience)).toBe(
        "Claude (work) is not used for other people's work. Turn it on in its account window.",
      );
      expect(accountUseRefusalSentence("not_used_in_arc", NAME, audience)).toBe(
        "Claude (work) is not used in Arc. Turn it on in its account window.",
      );
    }
  });
});

describe("accountUseRefusalMessage words a refusal for the turn it answers", () => {
  it("an outsider's turn, passed or held by the run, gets the reason only", async () => {
    const passed = accountUseRefusalMessage(STORE, "anthropic:work", "not_for_others", { outside: true });
    expect(passed).toBe(OUTSIDER_WORDS.not_for_others);
    leaksNothing(passed);
    await runInTurnUseScope({ outside: true, unattended: false }, async () => {
      // The run's turn wins: neither the no-turn word nor an inside context widens an outsider's run.
      for (const turn of [undefined, OUTSIDE_ANY_TURN, { outside: false, unattended: false }]) {
        expect(accountUseRefusalMessage(STORE, "anthropic:work", "not_for_others", turn)).toBe(
          OUTSIDER_WORDS.not_for_others,
        );
      }
    });
  });

  it("an unknown turn (nothing passed, no run) is judged outside: the reason only", () => {
    expect(accountUseRefusalMessage(STORE, "anthropic:work", "not_used_in_arc")).toBe(OUTSIDER_WORDS.not_used_in_arc);
  });

  it("the operator's own turn, their unattended job and a call for no turn keep the account's name", async () => {
    for (const turn of [
      OUTSIDE_ANY_TURN,
      { outside: false, unattended: false },
      { outside: false, unattended: true },
    ] as const) {
      const text = accountUseRefusalMessage(STORE, "anthropic:work", "not_for_unattended", turn);
      expect(text).toMatch(/ is not used for unattended work\. Turn it on in its account window\.$/);
      expect(text).not.toMatch(/^This isn't/);
    }
    await runInTurnUseScope({ outside: false, unattended: false }, async () => {
      expect(accountUseRefusalMessage(STORE, "anthropic:work", "not_used_in_arc")).toMatch(
        / is not used in Arc\. Turn it on in its account window\.$/,
      );
    });
  });
});

describe("the availability verdict's explanation", () => {
  const NOW = Date.parse("2026-12-07T18:00:00Z");
  function verdict(context?: { outside?: boolean; unattended?: boolean }) {
    return decideAvailabilityVerdict({
      query: {
        kind: "chat",
        modelRef: { provider: "anthropic", model: "claude-opus-5-5" },
        caller: "automatic",
        now: NOW,
        ...(context ? { context } : {}),
      },
      modelKey: "anthropic/claude-opus-5-5",
      modelLabel: "Claude Opus 5.5",
      poolName: "Default Pool",
      providerDisabled: false,
      poolCapabilityDisabled: false,
      modelIgnored: false,
      accounts: [
        {
          profileId: "anthropic:work",
          provider: "anthropic",
          inPool: true,
          credentialState: "ok",
          servesKind: true,
          servesModel: true,
          accountKind: "subscription",
          accountName: NAME,
          useRefusal: "not_for_others",
        },
      ],
      now: NOW,
    });
  }

  it("gives an outsider's turn the reason only, and the operator the account's name", () => {
    const outsider = verdict({ outside: true });
    expect(outsider.reason).toBe("not_for_others");
    expect(outsider.explanation).toBe(OUTSIDER_WORDS.not_for_others);
    leaksNothing(outsider.explanation);
    for (const context of [undefined, { outside: false }]) {
      expect(verdict(context).explanation).toBe(
        "Claude (work) is not used for other people's work. Turn it on in its account window.",
      );
    }
  });
});
