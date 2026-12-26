import { describe, expect, it } from "vitest";
import {
  agentVoiceLine,
  callSentence,
  changedWithProvider,
  clearedWithStandardVoice,
  fastCallProblem,
  setByAsking,
  voiceNotesSentence,
  voiceTraits,
} from "@/components/voice-page/agents/agent-voice-words";
import { findVoices, traitOptions, voiceGroups } from "@/components/voice-page/agents/voice-filters";
import { NOT_VOICED, notVoiced } from "@/components/voice-page/agents/not-voiced";
import { agentSupportsSpokenReplies } from "@/lib/agent-detail-policy";

const names = (_provider: string, voiceId: string) => ({ v1: "Willow" })[voiceId];

describe("an agent's line in the list", () => {
  it("names its own voice, or the standard one, and says when its calls are fast", () => {
    expect(agentVoiceLine({ config: { ttsVoiceName: "Willow" }, ownVoice: true, fastCalls: false })).toBe("Willow");
    expect(agentVoiceLine({ config: {}, ownVoice: false, fastCalls: false })).toBe("Standard voice");
    expect(agentVoiceLine({ config: {}, ownVoice: false, fastCalls: true })).toBe("Standard voice · Fast calls");
    expect(agentVoiceLine({ config: { ttsProvider: "openai" }, ownVoice: true, fastCalls: false })).toBe("Its own, on OpenAI");
  });
});

describe("what a call does", () => {
  it("says who listens, who answers and who speaks on a standard call", () => {
    const answers = {
      call: {
        steps: [
          { step: "listening", provider: "elevenlabs", decidedBy: "list" },
          { step: "speaking", provider: "elevenlabs", voice: "v1", decidedBy: "agent" },
        ],
      },
    };
    expect(callSentence(answers, "Nova", names)).toBe(
      "ElevenLabs listens, Nova answers with its own model, and Willow speaks.",
    );
  });

  it("names the provider when the voice has no known name, never its id", () => {
    const answers = {
      call: {
        steps: [
          { step: "listening", provider: "openai", decidedBy: "list" },
          { step: "speaking", provider: "elevenlabs", voice: "Xb7hH8MSUJpSbSDYk0k2", decidedBy: "list" },
        ],
      },
    };
    expect(callSentence(answers, "Nova", names)).toBe("OpenAI listens, Nova answers with its own model, and ElevenLabs speaks.");
  });

  it("says a live model talks on a fast call, and gives the runtime's reason when a call would not start", () => {
    expect(
      callSentence({ call: { steps: [{ step: "conversing", provider: "openai", decidedBy: "call-mode" }] } }, "Nova", names),
    ).toBe("OpenAI’s live model listens and answers. It can ask Nova to do things.");
    expect(callSentence({ call: { steps: [], refusal: { message: "OpenAI is turned off." } } }, "Nova", names)).toBe(
      "A call would not start: OpenAI is turned off.",
    );
  });

  it("says when a fast call is not running as chosen", () => {
    expect(fastCallProblem({ call: { steps: [{ step: "speaking", provider: "openai", decidedBy: "list" }] } }, true)).toMatch(
      /its calls are standard ones/,
    );
    expect(
      fastCallProblem(
        {
          call: {
            steps: [
              {
                step: "conversing",
                provider: "openai",
                decidedBy: "call-mode",
                passedBy: [{ key: "xai", why: "its connection cannot serve voice now" }],
              },
            ],
          },
        },
        true,
      ),
    ).toBe("Its voice on fast calls is on Grok (xAI), which can’t serve now: its connection cannot serve voice now.");
    expect(fastCallProblem({ call: { steps: [{ step: "speaking", decidedBy: "list" }] } }, false)).toBeUndefined();
  });
});

describe("voice notes", () => {
  it("names the service, or this machine's transcriber when the config puts one first", () => {
    expect(voiceNotesSentence({ transcription: { steps: [{ step: "listening", provider: "elevenlabs", decidedBy: "list" }] } })).toBe(
      "ElevenLabs turns them into text, for every agent.",
    );
    expect(voiceNotesSentence({ transcription: { steps: [{ step: "listening", decidedBy: "config" }] } })).toMatch(/on this machine/);
    expect(voiceNotesSentence(null)).toBeUndefined();
  });
});

describe("what decides unseen is said", () => {
  it("lists every setting with no control on the page that is set for the agent, and nothing that is not", () => {
    expect(
      setByAsking(
        {
          ttsModel: "eleven_v4",
          narrationModel: "eleven_v4",
          sttProvider: "openai",
          sttModel: "gpt-transcribe",
          sttLanguage: "de",
          ttsSpeed: 1.1,
          ttsInstructions: "Calm",
          narrationStability: 0,
        },
        "eleven_flash",
      ).map(([label]) => label),
    ).toEqual([
      "Speech model",
      "Model for reading with expression",
      "Listens on calls with",
      "Language",
      "Speed",
      "Speaking style",
      "Steadiness when reading",
    ]);
    expect(setByAsking({ ttsVoiceId: "v1" })).toEqual([]);
  });

  it("says what Standard voice clears besides the voice, only when something is set", () => {
    expect(clearedWithStandardVoice({ ttsProvider: "openai", ttsVoiceId: "marin" })).toBeUndefined();
    expect(clearedWithStandardVoice({ ttsModel: "m" })).toBe("This also clears its own speech model.");
    expect(clearedWithStandardVoice({ ttsModel: "m", narrationModel: "n", sttProvider: "openai" })).toBe(
      "This also clears its own speech model, model for reading with expression and listening service on calls.",
    );
  });

  it("always says which service will speak when it changes, then what goes or moves with it", () => {
    expect(changedWithProvider({ ttsProvider: "elevenlabs", ttsModel: "m" }, "elevenlabs")).toBeUndefined();
    expect(changedWithProvider({ ttsProvider: "elevenlabs" }, "openai")).toBe("This makes it speak with OpenAI.");
    // An agent on the standard voice moves too, when the voice is not on the service that speaks for it now.
    expect(changedWithProvider({}, "openai", "elevenlabs")).toBe("This makes it speak with OpenAI.");
    expect(changedWithProvider({}, "elevenlabs", "elevenlabs")).toBeUndefined();
    expect(changedWithProvider({ ttsProvider: "elevenlabs", ttsModel: "m", sttProvider: "elevenlabs" }, "openai")).toBe(
      "This makes it speak with OpenAI, and listen with it on calls. The models chosen for it on ElevenLabs are cleared.",
    );
  });
});

describe("the list of voices", () => {
  const voices = [
    { voiceId: "a", name: "Willow", category: "professional", gender: "female", accent: "british" },
    { voiceId: "b", name: "Fennel", category: "premade", gender: "male", description: "Calm, low" },
    { voiceId: "c", name: "Moss", category: "shared", gender: "male" },
  ];

  it("puts the account's own voices first, then the provider's", () => {
    expect(voiceGroups(voices, "ElevenLabs").map((group) => [group.label, group.voices.map((voice) => voice.name)])).toEqual([
      ["Your voices", ["Willow"]],
      ["ElevenLabs library", ["Fennel", "Moss"]],
    ]);
  });

  it("finds by any trait, filters by one, and offers only the traits the voices state", () => {
    expect(findVoices(voices, "calm", {}).map((voice) => voice.name)).toEqual(["Fennel"]);
    expect(findVoices(voices, "", { gender: "male" }).map((voice) => voice.name)).toEqual(["Fennel", "Moss"]);
    expect(traitOptions(voices)).toEqual({ gender: ["female", "male"], accent: ["british"], age: [], useCase: [] });
  });

  it("says a voice's traits in a few words and leaves out a paragraph", () => {
    expect(voiceTraits(voices[0])).toBe("Female · British");
    // Its age has a filter; in the line it would push the description off a phone.
    expect(voiceTraits({ ...voices[0], age: "young" })).toBe("Female · British");
    expect(voiceTraits({ ...voices[1], description: "x".repeat(41) })).toBe("Male");
  });
});

describe("the agents that don't speak", () => {
  it("are the ones the composer offers no Speak back or call, each with its reason", () => {
    const agents = [
      { id: "main", executionKind: "embedded" as const },
      { id: "passthrough", executionKind: "embedded" as const },
      { id: "helper", sandbox: true, executionKind: "embedded" as const },
      { id: "coder", executionKind: "acp" as const },
      { id: "far", executionKind: "a2a" as const },
    ];
    expect(agents.map(notVoiced)).toEqual([null, "passthrough", "sandboxed", "harness", "remote"]);
    for (const agent of agents) expect(notVoiced(agent) === null, agent.id).toBe(agentSupportsSpokenReplies(agent));
    for (const reason of Object.values(NOT_VOICED)) expect(reason.text).toMatch(/\.$/);
  });
});
