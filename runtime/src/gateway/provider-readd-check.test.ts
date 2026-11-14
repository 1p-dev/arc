import { describe, expect, it } from "vitest";
import {
  decideProviderReadd,
  EMPTY_READD_RECORD,
  findingKey,
  savedDefaultFindings,
  type ReaddDecision,
  type ReaddFinding,
  type ReaddInputs,
  type ReaddRecord,
  type RetiredSetting,
  choiceFindings,
  savedChoiceFindings,
  voiceKeyStoreFindings,
} from "./provider-readd-check.js";
import type { ModelPurposesPayload, PurposeAnswer, PurposeProvider } from "./server-methods/model-purposes.js";

// The re-add check decides, from what it finds and what it last announced,
// whether the bell says anything (plan one-provider-connection, phase 2): ONCE
// per record, never again (not after a reboot, a re-add, or while items stay
// open), a new record for a later upgrade's retired settings, and gone from the
// bell once nothing is missing.

const VOYAGE: ReaddFinding = { kind: "choice", purpose: "embedding", provider: "voyage", reason: "not-connected" };
const JUDGE: ReaddFinding = { kind: "choice", purpose: "judgement", provider: "openai", reason: "needs-api-key" };
const KEY: RetiredSetting = { purpose: "embedding", setting: "agents.defaults.memorySearch.remote.apiKey" };
const AGENT_URL: RetiredSetting = { purpose: "embedding", setting: "agents.list[helper].memorySearch.remote.baseUrl" };

const inputs = (over: Partial<ReaddInputs> = {}): ReaddInputs => ({
  record: EMPTY_READD_RECORD,
  noticePending: false,
  choices: [],
  retiredNow: [],
  ...over,
});

/** Run one boot on `record` and return what it decided plus the record it leaves, with the notice it raised. */
function boot(over: Partial<ReaddInputs>, requestId = "req-1"): { decision: ReaddDecision; record: ReaddRecord } {
  const decision = decideProviderReadd(inputs(over));
  const record = decision.action === "announce" ? { ...decision.record, requestId } : decision.record;
  return { decision, record };
}

describe("the re-add decision", () => {
  it("says nothing when nothing was lost", () => {
    expect(decideProviderReadd(inputs())).toEqual({
      action: "clear",
      cancelPending: false,
      record: EMPTY_READD_RECORD,
    });
  });

  it("announces one feature whose saved choice names a provider that is not connected", () => {
    const decision = decideProviderReadd(inputs({ choices: [VOYAGE] }));
    expect(decision).toMatchObject({ action: "announce", findings: [VOYAGE] });
  });

  it("announces a retired setting the config held, by its name", () => {
    const decision = decideProviderReadd(inputs({ retiredNow: [KEY] }));
    expect(decision).toMatchObject({ action: "announce", findings: [{ kind: "retired", ...KEY }] });
    expect(decision.record.retired).toEqual([KEY]);
  });

  it("announces the same result once across two boots", () => {
    const first = boot({ choices: [VOYAGE] });
    expect(first.decision.action).toBe("announce");
    const second = boot({ record: first.record, noticePending: true, choices: [VOYAGE] });
    expect(second.decision.action).toBe("keep");
    // Dismissed, and still lost: the operator has been told, so the bell stays quiet.
    const third = boot({ record: second.record, noticePending: false, choices: [VOYAGE] });
    expect(third.decision.action).toBe("keep");
  });

  it("does not announce a later loss on a record already raised, whatever is open", () => {
    const first = boot({ choices: [VOYAGE] });
    expect(first.record.raisedAt).toBeUndefined();
    const raised = { ...first.record, raisedAt: "2026-11-14T10:00:00.000Z" };
    for (const noticePending of [true, false]) {
      const second = decideProviderReadd(inputs({ record: raised, noticePending, choices: [VOYAGE, JUDGE] }));
      expect(second.action).toBe("keep");
      expect(second.record.raisedAt).toBe(raised.raisedAt);
    }
  });

  it("does not announce again after a re-add that leaves items open", () => {
    const raised = { ...boot({ choices: [VOYAGE, JUDGE] }).record, raisedAt: "2026-11-14T10:00:00.000Z" };
    // The operator re-added voyage; judgement is still open, and the bell copy was dismissed.
    expect(decideProviderReadd(inputs({ record: raised, choices: [JUDGE] })).action).toBe("keep");
  });

  it("announces a retired setting no record has named, once, for a later upgrade's new record", () => {
    const raised = { ...boot({ choices: [VOYAGE] }).record, raisedAt: "2026-11-14T10:00:00.000Z" };
    const decision = decideProviderReadd(
      inputs({ record: raised, noticePending: true, choices: [VOYAGE], retiredNow: [KEY] }),
    );
    expect(decision).toMatchObject({ action: "announce", findings: [VOYAGE, { kind: "retired", ...KEY }] });
    // Once it is raised the new record is shown too.
    const again = decideProviderReadd(
      inputs({
        record: { ...decision.record, raisedAt: "2026-11-15T10:00:00.000Z" },
        choices: [VOYAGE],
        retiredNow: [KEY],
      }),
    );
    expect(again.action).toBe("keep");
  });

  it("treats a record an older build wrote, with what it announced and no marker, as raised", () => {
    const older = { ...EMPTY_READD_RECORD, requestId: "req-old", announced: [findingKey(VOYAGE)] };
    expect(decideProviderReadd(inputs({ record: older, noticePending: true, choices: [VOYAGE, JUDGE] })).action).toBe(
      "keep",
    );
  });

  it("keeps a retired setting in the record while its notice is in the bell, after the migration that found it", () => {
    const first = boot({ retiredNow: [KEY] });
    // The next boot no longer sees it in 1p.json; the notice the operator has not opened still names it.
    const second = boot({ record: first.record, noticePending: true });
    expect(second.decision.action).toBe("keep");
    expect(second.record.retired).toEqual([KEY]);
    // Opened or dismissed: settled, and with nothing else missing the record empties.
    const third = boot({ record: second.record, noticePending: false });
    expect(third.decision).toMatchObject({ action: "clear", cancelPending: false });
    expect(third.record.retired).toEqual([]);
  });

  it("does not announce again an agent file's retired setting it finds on every boot", () => {
    // The boot's capture has already put it in the record when the check runs.
    const captured = { ...EMPTY_READD_RECORD, retired: [AGENT_URL] };
    const first = boot({ record: captured, retiredNow: [AGENT_URL] });
    expect(first.decision.action).toBe("announce");
    for (let restart = 0; restart < 3; restart += 1) {
      const next = boot({
        record: { ...first.record, retired: [AGENT_URL] },
        noticePending: false,
        retiredNow: [AGENT_URL],
      });
      expect(next.decision.action).toBe("keep");
      expect(next.record.retired).toEqual([AGENT_URL]);
    }
    // Once the agent is written without it, it is settled and the record empties.
    expect(boot({ record: first.record, noticePending: false }).decision.action).toBe("clear");
  });

  it("announces a setting the boot captured and a restart cut off before the check", () => {
    const captured = { ...EMPTY_READD_RECORD, retired: [KEY] };
    // The next boot no longer finds it in 1p.json: the record still holds it, never announced.
    const decision = decideProviderReadd(inputs({ record: captured }));
    expect(decision).toMatchObject({ action: "announce", findings: [{ kind: "retired", ...KEY }] });
  });

  it("takes the notice out of the bell once nothing is missing", () => {
    const first = boot({ choices: [VOYAGE] });
    expect(decideProviderReadd(inputs({ record: first.record, noticePending: true }))).toMatchObject({
      action: "clear",
      cancelPending: true,
    });
  });

  it("does not announce a loss again when it comes back after it was resolved", () => {
    const first = boot({ choices: [VOYAGE] });
    const resolved = boot({ record: { ...first.record, raisedAt: "2026-11-14T10:00:00.000Z" }, noticePending: true });
    expect(resolved.decision.action).toBe("clear");
    // The marker and what was announced survive the clear.
    expect(resolved.record).toMatchObject({ raisedAt: "2026-11-14T10:00:00.000Z", announced: [findingKey(VOYAGE)] });
    expect(boot({ record: resolved.record, choices: [VOYAGE] }).decision.action).toBe("keep");
  });

  it("names a finding by its values: the purpose, the provider and the seam's reason, or the setting", () => {
    expect(findingKey(VOYAGE)).toBe("choice:embedding:voyage:not-connected");
    expect(findingKey({ kind: "retired", ...KEY })).toBe("retired:agents.defaults.memorySearch.remote.apiKey");
  });
});

describe("image generation and video description, purposes since phase 5", () => {
  it("name a saved choice, the first row of the list, whose provider cannot serve until it is connected", () => {
    const lost = { saved: "gpt-image-1", status: "current" as const };
    const findings = savedChoiceFindings(
      payload({
        "image-generation": {
          providers: [provider({ provider: "xai", usable: false, reason: "needs-api-key", current: lost })],
        },
        "video-description": {
          providers: [provider({ provider: "google", usable: false, reason: "not-connected", current: lost })],
        },
      }),
    );
    expect(findings.map(findingKey)).toEqual([
      "choice:image-generation:xai:needs-api-key",
      "choice:video-description:google:not-connected",
    ]);
  });
});

describe("the saved defaults models.purposes does not list", () => {
  // mai after phase 5 (roll 32, 2026-11-13): the default image model was
  // xai/grok-imagine-image-2.0 and xAI connected only by a SuperGrok sign-in,
  // and the bell listed transcription and web search but not images.
  it("name the default image model whose provider cannot serve until it is connected", () => {
    expect(
      savedDefaultFindings([
        { purpose: "image-generation", provider: "xai", reason: "needs-api-key" },
        { purpose: "image-generation", provider: "fal", reason: "not-connected" },
      ]),
    ).toEqual([
      { kind: "choice", purpose: "image-generation", provider: "xai", reason: "needs-api-key" },
      { kind: "choice", purpose: "image-generation", provider: "fal", reason: "not-connected" },
    ]);
  });

  it("leave out a default that serves, one switched off, and one cooling down", () => {
    expect(
      savedDefaultFindings([
        { purpose: "image-generation", provider: "google" },
        { purpose: "image-generation", provider: "openai", reason: "switched-off" },
        { purpose: "image-generation", provider: "fal", reason: "unavailable" },
      ]),
    ).toEqual([]);
  });

  it("is not announced after an earlier notice that did not list it: the record was shown once", () => {
    const first = boot({ choices: [VOYAGE] });
    const image = savedDefaultFindings([{ purpose: "image-generation", provider: "xai", reason: "needs-api-key" }]);
    expect(image.map(findingKey)).toEqual(["choice:image-generation:xai:needs-api-key"]);
    expect(
      decideProviderReadd(inputs({ record: first.record, noticePending: true, choices: [VOYAGE, ...image] })),
    ).toMatchObject({ action: "keep" });
  });
});

function provider(over: Partial<PurposeProvider>): PurposeProvider {
  return { provider: "openai", rows: [], usable: true, ...over };
}

function payload(purposes: Partial<Record<string, PurposeAnswer>>): ModelPurposesPayload {
  const empty: PurposeAnswer = { providers: [] };
  return {
    revision: 1,
    purposes: {
      "image-generation": empty,
      "image-description": empty,
      "video-description": empty,
      "web-search": empty,
      "audio-description": empty,
      transcription: empty,
      "realtime-transcription": empty,
      speech: empty,
      narration: empty,
      "realtime-voice": empty,
      embedding: empty,
      judgement: empty,
      ...purposes,
    } as ModelPurposesPayload["purposes"],
  };
}

describe("the saved choices that lost their provider", () => {
  const saved = { saved: "voyage-3", status: "current" as const };

  it("are the chosen providers that are not connected, or connected only by a sign-in", () => {
    const found = savedChoiceFindings(
      payload({
        embedding: {
          providers: [
            provider({ provider: "openai", usable: false, reason: "not-connected" }),
            provider({ provider: "voyage", usable: false, reason: "not-connected", current: saved }),
          ],
        },
        judgement: {
          providers: [provider({ provider: "google", usable: false, reason: "needs-api-key", current: saved })],
        },
      }),
    );
    expect(found).toEqual([
      { kind: "choice", purpose: "embedding", provider: "voyage", reason: "not-connected" },
      { kind: "choice", purpose: "judgement", provider: "google", reason: "needs-api-key" },
    ]);
  });

  it("leave out a provider the operator switched off, one cooling down, and one that serves", () => {
    const found = savedChoiceFindings(
      payload({
        embedding: { providers: [provider({ usable: false, reason: "switched-off", current: saved })] },
        judgement: {
          providers: [
            provider({ provider: "google", usable: false, reason: "unavailable", current: saved }),
            provider({ provider: "openai", usable: true, current: saved }),
          ],
        },
      }),
    );
    expect(found).toEqual([]);
  });

  // Phase 4: web search runs on its provider's connection, and its saved choice
  // is the first search provider the operator placed (carried from tools.web.search.provider), which may name a provider that runs no model.
  it("include the configured search provider when its connection cannot serve, with or without a row", () => {
    const search = (configured: string, entry: PurposeProvider) =>
      savedChoiceFindings(payload({ "web-search": { providers: [entry], configured } }));
    expect(search("brave", provider({ provider: "brave", usable: false, reason: "not-connected" }))).toEqual([
      { kind: "choice", purpose: "web-search", provider: "brave", reason: "not-connected" },
    ]);
    expect(
      search("gemini", provider({ provider: "google", settingId: "gemini", usable: false, reason: "needs-api-key" })),
    ).toEqual([{ kind: "choice", purpose: "web-search", provider: "google", reason: "needs-api-key" }]);
    expect(search("brave", provider({ provider: "brave", usable: true }))).toEqual([]);
    expect(search("brave", provider({ provider: "exa", usable: false, reason: "not-connected" }))).toEqual([]);
    expect(
      savedChoiceFindings(
        payload({
          "web-search": { providers: [provider({ provider: "brave", usable: false, reason: "not-connected" })] },
        }),
      ),
    ).toEqual([]);
  });

  // Every purpose default that cannot run is named (operator, 2026-11-13). Image
  // description runs on chat's dispatch, so its `not-connected` is a provider with
  // no account at all.
  it("include a saved image description model on a provider with no account", () => {
    const found = savedChoiceFindings(
      payload({
        "image-description": {
          providers: [
            provider({ provider: "openrouter", usable: false, reason: "not-connected", current: saved }),
            provider({ provider: "google", usable: false, reason: "not-connected" }),
          ],
        },
      }),
    );
    expect(found).toEqual([
      { kind: "choice", purpose: "image-description", provider: "openrouter", reason: "not-connected" },
    ]);
  });

  // Phase 5: transcription takes its key from the connection, so a saved pick on a
  // provider that is not connected (a Deepgram key that was only in the
  // environment) is a lost provider.
  it("include a saved transcription choice whose provider is not connected", () => {
    const found = savedChoiceFindings(
      payload({
        transcription: {
          providers: [
            provider({ provider: "deepgram", usable: false, reason: "not-connected", current: saved }),
            provider({ provider: "groq", usable: false, reason: "not-connected" }),
          ],
        },
        "audio-description": {
          providers: [provider({ provider: "google", usable: false, reason: "needs-api-key", current: saved })],
        },
      }),
    );
    expect(found).toEqual([
      { kind: "choice", purpose: "transcription", provider: "deepgram", reason: "not-connected" },
      { kind: "choice", purpose: "audio-description", provider: "google", reason: "needs-api-key" },
    ]);
  });

  // Phase 6: voice takes its key from the connection, so a saved voice model
  // pick on a provider that is not connected is a voice that lost it.
  it("include a saved voice model pick whose provider is not connected, for each voice purpose", () => {
    const lost = {
      providers: [provider({ provider: "elevenlabs", usable: false, reason: "not-connected", current: saved })],
    };
    const found = savedChoiceFindings(
      payload({ speech: lost, narration: lost, "realtime-transcription": lost, "realtime-voice": lost }),
    );
    expect(found.map((finding) => finding.kind === "choice" && finding.purpose)).toEqual([
      "speech",
      "narration",
      "realtime-transcription",
      "realtime-voice",
    ]);
  });
});

describe("the voice key store's providers that lost their voice", () => {
  // Phase 6: the voice key store is no longer read. A provider it held a key
  // for is a lost voice until its connection serves, whatever is saved.
  const speech = (entries: PurposeProvider[]) => payload({ speech: { providers: entries } });

  it("are the store's providers whose connection cannot serve until it is connected", () => {
    const found = voiceKeyStoreFindings(
      speech([
        provider({ provider: "elevenlabs", usable: false, reason: "not-connected" }),
        provider({ provider: "openai", usable: false, reason: "needs-api-key" }),
      ]),
      ["elevenlabs", "openai"],
    );
    expect(found).toEqual([
      { kind: "choice", purpose: "speech", provider: "elevenlabs", reason: "not-connected" },
      { kind: "choice", purpose: "speech", provider: "openai", reason: "needs-api-key" },
    ]);
  });

  it("leave out a provider the store never held, one that serves now, and one switched off", () => {
    const found = voiceKeyStoreFindings(
      speech([
        provider({ provider: "elevenlabs", usable: false, reason: "not-connected" }),
        provider({ provider: "openai", usable: true }),
        provider({ provider: "fixture-voice", usable: false, reason: "switched-off" }),
      ]),
      ["openai", "fixture-voice"],
    );
    expect(found).toEqual([]);
  });

  it("are listed once beside a saved pick on the same provider", () => {
    const lost = provider({
      provider: "elevenlabs",
      usable: false,
      reason: "not-connected",
      current: { saved: "fixture-speech", status: "current" },
    });
    expect(choiceFindings(speech([lost]), ["elevenlabs"])).toEqual([
      { kind: "choice", purpose: "speech", provider: "elevenlabs", reason: "not-connected" },
    ]);
  });
});
