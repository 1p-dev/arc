import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { codeOf, codeOfFile, RUNTIME_ROOT, sourceFilesIn } from "../../../test/helpers/source-tree.js";

/**
 * One voice resolver (voice-routing plan, section 03, "Said and logged"). What
 * an agent uses for each voice function, a call, a spoken reply, `audio_say`,
 * narration, the phone plugin's speech and a transcription, is chosen in
 * `src/voice/resolver/` and nowhere else, so the log line, the pages and the
 * `models` tool's `voice` read say what the path did. This reads every source
 * file of the runtime and its extensions and fails when a file outside the
 * resolver orders voice providers, picks a voice model or picks a voice with
 * one of the voice paths' choosing primitives.
 *
 * Each other file that names one is listed below, with the kind of exception
 * it is: `list` (a list's own builder or reader, which the resolver asks),
 * `rule` (a rule the resolver asks, such as which model a call can stream),
 * `not a choice` (it draws, reports or writes, and nothing runs on what it
 * reads), or `on purpose` (a fixed fallback the path owns). A file that no
 * longer does what its entry says fails too, so the list cannot hide a new one.
 * Comments may name anything.
 *
 * Paths no pattern here sees, because they choose by a setting or a fixed
 * provider rather than through a primitive: Talk's provider (`talk.*` in the
 * config, handed to the resolver as the request), the speech providers' own
 * voice and model for a spoken reply (`messages.tts`, which the resolver
 * reports), and the phone plugin's listening (OpenAI, fixed; the plugin has no
 * seam to the resolver yet).
 */

const CATEGORIES = ["list", "rule", "not a choice", "on purpose"] as const;
type Category = (typeof CATEGORIES)[number];
type Allowed = ReadonlyMap<string, `${Category}: ${string}`>;

const RESOLVER_DIR = "src/voice/resolver/";

/** A call's providers and models: its lists' orders (speaking, listening, the retired Live calls) and its choosers. */
const CALL_CHOICE =
  /\b(?:chooseLiveVoiceProvider|liveVoiceKindOrder|callSpeakingKindOrder|callListeningKindOrder|chooseCallListening|inferVoiceProvider|inferVoiceProviderBy|inferListeningProvider|chooseCallProviders|liveTranscriptionModel|liveCallSpeechModel)\b/;
/** Whether a call runs realtime, and on which model and voice, or what an agent's Realtime with can name. */
const REALTIME_CHOICE = /\b(?:realtimeVoiceEnabled|realtimeVoiceFor|realtimeCallChoice|realtimeWithOptions)\b/;
/** The Spoken replies list's order and its candidates. */
const SPEECH_ORDER = /\b(?:readSpeechOrder|speechCandidates|speechKindOrder)\b/;
/** The Transcription list's chain. */
const TRANSCRIPTION_CHAIN = /\b(?:recordingTranscribersOf|transcriptionKindOrder)\b/;
/** A voice model or a voice picked for a provider. */
const MODEL_OR_VOICE_PICK = /\b(?:defaultVoiceModelFor|HOUSE_SPEECH_VOICES)\b/;

const CALLS: Allowed = new Map([
  ["src/voice/live-voice-kind.ts", "list: the Live calls list's own builder"],
  ["src/voice/call-speaking-order.ts", "list: a chained call's speaking order's own builder, Speech's order for calls"],
  ["src/voice/call-listening-kind.ts", "list: Listening on calls' own builder"],
  [
    "src/voice/call-answers-upgrade.ts",
    "rule: the upgrade that keeps every answer asks the resolver's choosers for a call's answer before and after",
  ],
  [
    "src/gateway/call-answers-notice.ts",
    "rule: hands the upgrade the call's lists, before and after, read once at boot",
  ],
  ["src/voice/voice-models.ts", "rule: which speech model a call can stream, which the resolver asks"],
  [
    "src/gateway/server-methods/model-purposes.ts",
    "not a choice: the Voice Models page's rows of Live calls and Listening on calls",
  ],
  ["src/voice/setup-tool.ts", "not a choice: voice_setup says what calls speak with after it stores a model"],
]);

const REALTIME: Allowed = new Map([
  ["src/voice/realtime-mode.ts", "rule: builds the realtime session from the resolver's choice, asked through it"],
  [
    "src/gateway/server-methods/voice.ts",
    "not a choice: the plan check asks the resolver whether a call runs realtime, to check the voice it would speak, and the agent's voice page asks what its Realtime with can name",
  ],
  ["src/voice/setup-tool.ts", "not a choice: set_voice says whether the Realtime with it stored can serve now"],
]);

const SPEECH: Allowed = new Map([
  ["src/tts/speech-kind.ts", "list: the Spoken replies list's own builder"],
  ["src/tts/tts.ts", "list: reads the Spoken replies list, hands it to the resolver, and writes /tts provider"],
  ["src/voice/audio-say-tool.ts", "list: hands the resolver the list read with the voice connection's answer"],
  [
    "src/voice/phone-line-voice.ts",
    "list: reads the list for a caller's turn only to say whether any voice may speak on a phone line's call; what speaks is still chosen through tts.ts",
  ],
  ["src/gateway/server-methods/tts.ts", "not a choice: the tts status's list of providers"],
  ["src/gateway/server-methods/model-purposes.ts", "not a choice: the Voice Models page's rows of Speech"],
]);

const TRANSCRIPTION: Allowed = new Map([
  ["src/media-understanding/recording-transcriber.ts", "list: the Transcription list's own builder"],
  ["src/gateway/server-methods/model-purposes.ts", "not a choice: the Voice Models page's rows of Transcription"],
]);

const PICKS: Allowed = new Map([
  ["src/voice/voice-models.ts", "rule: the installation's pick for a provider, else the catalogue's default"],
  ["src/tts/speech-kind.ts", "list: a Speech row's model, for the operator's ignore switch"],
  ["src/canon/voice-speech-models.ts", "rule: the house voices, the canon's"],
  [
    "src/voice/unnamed-speech-voice.ts",
    "rule: the one voice unnamed speech speaks with, which the resolver, audio_say and spoken replies ask",
  ],
  ["src/voice/realtime-kind.ts", "list: the Realtime list's own builder, whose rows are each provider's pick"],
  ["src/voice/call-listening-kind.ts", "list: Listening on calls' own builder, whose rows are each provider's pick"],
  [
    "src/voice/voice-plan-check.ts",
    "on purpose: the house voice a call speaks with when the ElevenLabs plan refuses the agent's",
  ],
]);

type Reader = { name: string; pattern: RegExp; allowed: Allowed };

const READERS: Reader[] = [
  { name: "chooses a call's providers or models", pattern: CALL_CHOICE, allowed: CALLS },
  { name: "decides whether a call runs realtime", pattern: REALTIME_CHOICE, allowed: REALTIME },
  { name: "orders the Spoken replies list", pattern: SPEECH_ORDER, allowed: SPEECH },
  { name: "builds the Transcription chain", pattern: TRANSCRIPTION_CHAIN, allowed: TRANSCRIPTION },
  { name: "picks a voice model or a voice", pattern: MODEL_OR_VOICE_PICK, allowed: PICKS },
];

/** Every source file, its own definitions aside: a module that defines a primitive names it in its own export. */
const FILES = [...sourceFilesIn("src"), ...sourceFilesIn("extensions")].filter(
  (file) => !file.startsWith(RESOLVER_DIR),
);
const CODE = new Map(FILES.map((file) => [file, codeOfFile(file)] as const));

describe("the voice resolver is the one place a voice path chooses", () => {
  for (const reader of READERS) {
    it(`no file outside the resolver ${reader.name}, but the ones named`, () => {
      const found = FILES.filter((file) => reader.pattern.test(CODE.get(file) ?? ""));
      expect(found.filter((file) => !reader.allowed.has(file)).toSorted()).toEqual([]);
    });

    it(`names no file that no longer ${reader.name}, so the list cannot hide a new one`, () => {
      const stale = [...reader.allowed.keys()].filter(
        (file) => !fs.existsSync(path.join(RUNTIME_ROOT, file)) || !reader.pattern.test(codeOfFile(file)),
      );
      expect(stale).toEqual([]);
    });
  }

  it("gives every exception one of the four kinds of rule", () => {
    for (const reader of READERS) {
      for (const [file, rule] of reader.allowed) {
        expect(
          CATEGORIES.some((category) => rule.startsWith(`${category}: `)),
          file,
        ).toBe(true);
      }
    }
  });

  it("finds each pattern in code and not in a comment, so a pass means something", () => {
    expect(CALL_CHOICE.test(codeOf("const order = liveVoiceKindOrder({ connected });"))).toBe(true);
    expect(CALL_CHOICE.test(codeOf("// inferVoiceProvider, in a comment only"))).toBe(false);
    expect(REALTIME_CHOICE.test(codeOf("if (realtimeVoiceEnabled(voice, connected)) {}"))).toBe(true);
    expect(SPEECH_ORDER.test(codeOf("const list = readSpeechOrder(cfg);"))).toBe(true);
    expect(TRANSCRIPTION_CHAIN.test(codeOf("const chain = recordingTranscribersOf(order);"))).toBe(true);
    expect(MODEL_OR_VOICE_PICK.test(codeOf('const model = defaultVoiceModelFor(cfg, "speech", provider);'))).toBe(true);
    expect(MODEL_OR_VOICE_PICK.test(codeOf("/* HOUSE_SPEECH_VOICES */"))).toBe(false);
  });

  it("holds the paths that start something: each asks the resolver", () => {
    const asks: ReadonlyArray<readonly [string, RegExp]> = [
      ["src/gateway/server-methods/voice.ts", /\bresolveCallRoute\(/],
      ["src/tts/tts.ts", /\bresolveSpeaking\(/],
      ["src/voice/audio-say-tool.ts", /\bresolveAudioSay\(/],
      ["src/voice/realtime-mode.ts", /\brealtimeCallChoice\(/],
      ["src/media-understanding/runner.ts", /\btranscriptionChain\(/],
      ["src/media-understanding/workspace-attachment-preprocessor.ts", /\btranscriptionChain\(/],
      ["src/gateway/server-methods/agent-audio-transcription.ts", /\btranscriptionChain\(/],
      ["src/sessions/chat-attachment-manifest.ts", /\btranscriptionChain\(/],
    ];
    for (const [file, pattern] of asks) {
      expect(pattern.test(codeOfFile(file)), file).toBe(true);
    }
  });
});
