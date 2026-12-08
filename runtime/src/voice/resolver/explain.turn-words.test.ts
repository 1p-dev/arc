/**
 * The voice explanation for whoever reads it (T-1207 Done Gate): the `voice` tool's `explain` answers in a run, whose
 * turn may be an outsider's. A row passed by because its account is off for this turn's use then reads the reason
 * only, with no account window and no "turn it on"; the operator's own reading keeps its words.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installFixtureCatalogue } from "../../../test/helpers/models.js";
import type { KindOrder } from "../../agents/routing/kind-resolver.js";
import type { RecordingTranscriberDeps } from "../../media-understanding/recording-transcriber.js";
import type { MediaUnderstandingProvider } from "../../media-understanding/types.js";
import { placeKindRows } from "../../test-utils/kind-lists.js";
import type { VoiceAnswer } from "./answer.js";
import { passedByForReader } from "./passed-by.js";
import type { SpeechOrder } from "./speech.js";

vi.mock("../live-voice-kind.js", () => ({
  liveVoiceKindOrder: () => ({ candidates: [], passedOver: [] }),
  chooseLiveVoiceProvider: () => "openai",
  liveVoiceRowAllowed: () => false,
  liveVoiceOfferedOnly: () => false,
  liveVoiceTurnedOff: () => false,
}));

const { explainAgentVoice } = await import("./explain.js");

const FIXTURE = "player-one-fixture-am";

const emptyOrder: KindOrder = {
  routable: [],
  notRoutable: [],
  off: [],
  customised: false,
  candidates: [],
  passedOver: [],
};

/** The Transcription list's one row, refused for other people's use. */
const refusedForOthers: RecordingTranscriberDeps = {
  mediaProviders: () => [
    { id: FIXTURE, transcribeAudio: async () => ({ text: "" }) } as unknown as MediaUnderstandingProvider,
  ],
  managedProviders: () => [],
  blockOf: () => "not-for-others",
  providerOrder: () => [],
  authStore: { version: 1, profiles: {} },
};

const deps = {
  cfg: {},
  agentVoice: null,
  connected: [],
  status: (provider: string) => ({ provider, connected: true as const, liveCalls: true as const }),
  speechOrder: (): SpeechOrder => ({ order: emptyOrder, providers: [], candidates: [] }),
  supports: () => false,
  transcriberDeps: refusedForOthers,
};

const OPERATOR_ONLY = /turn it on|account window/i;

let restore: (() => void) | undefined;
beforeEach(async () => {
  restore?.();
  restore = installFixtureCatalogue();
  await placeKindRows({});
});

describe("the voice explanation's passed-by words for its reader", () => {
  it("tells an outside turn the reason only, with no account window or turn it on", () => {
    const explained = explainAgentVoice("main", { ...deps, turnContext: { outside: true, unattended: false } });
    expect(explained.answers.transcription.steps[0]?.passedBy).toContainEqual(
      expect.objectContaining({ why: "not used for other people's chats" }),
    );
    expect(JSON.stringify(explained)).not.toMatch(OPERATOR_ONLY);
  });

  it("keeps the operator's words for the operator's own turn", () => {
    const explained = explainAgentVoice("main", { ...deps, turnContext: { outside: false, unattended: false } });
    expect(explained.answers.transcription.steps[0]?.passedBy).toContainEqual(
      expect.objectContaining({ why: "not used for other people's work (its account window can turn it on)" }),
    );
  });

  it("forwards turnContext to the transcription list reader so inside and outside turns see their own rows", () => {
    const turnAware: RecordingTranscriberDeps = {
      ...refusedForOthers,
      blockOf: (_provider, _cfg, turnContext) =>
        turnContext && "outside" in turnContext && !turnContext.outside ? undefined : "not-for-others",
    };
    const inside = explainAgentVoice("main", {
      ...deps,
      transcriberDeps: turnAware,
      turnContext: { outside: false, unattended: false },
    });
    expect(inside.answers.transcription.steps[0]?.provider).toBe(FIXTURE);
    expect(inside.answers.transcription.refusal).toBeUndefined();

    const outside = explainAgentVoice("main", {
      ...deps,
      transcriberDeps: turnAware,
      turnContext: { outside: true, unattended: false },
    });
    expect(outside.answers.transcription.steps[0]?.provider).toBeUndefined();
    expect(outside.answers.transcription.refusal?.code).toBe("no_transcriber");
  });

  it("rewords only the two turn rows, for an outsider", () => {
    const answer = (): VoiceAnswer => ({
      fn: "transcription",
      steps: [
        {
          step: "listening",
          decidedBy: "list",
          fixed: false,
          candidates: [],
          passedBy: [
            { key: "a", why: "not used for other people's work (its account window can turn it on)" },
            { key: "b", why: "not used for unattended work (its account window can turn it on)" },
            { key: "c", why: "not connected" },
          ],
        },
      ],
    });
    const outside = answer();
    passedByForReader([outside], { outside: true });
    expect(outside.steps[0]?.passedBy).toEqual([
      { key: "a", why: "not used for other people's chats" },
      { key: "b", why: "not used for unattended work" },
      { key: "c", why: "not connected" },
    ]);
    const inside = answer();
    passedByForReader([inside], { outside: false });
    expect(inside).toEqual(answer());
  });
});
