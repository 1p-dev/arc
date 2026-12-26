import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/policy/local-resource-principal.js")>()),
  isAgentJailed: (agentId: string | null | undefined) => agentId === "jailbot",
}));

// The provider access seam: the chosen transcriber is connected (one-provider-connection, phase 5:
// a transcription provider is connected by its connection, never by a config profile row alone).
const access = vi.hoisted(() => ({
  state: new Map<string, "ok" | "not-connected">([["openai", "ok"]]),
  fallback: "not-connected" as const,
  calls: [] as Array<{ provider: string }>,
}));
vi.mock("../../agents/providers/provider-access.js", async (importOriginal) =>
  (await import("../../test-utils/provider-access-fake.js")).fakeProviderAccessModule(await importOriginal(), access),
);

import { deleteAccountPool, writeAccountPool } from "../../agents/routing/pools-store.js";
import { currentTurnUseScope } from "../../agents/turn-use-scope.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { registerOperatorCardFacts, resetOperatorCardFactsForTests } from "../../infra/operator-card-facts.js";
import { resetOperatorLanguageForTests, setOperatorLanguageHintForTests } from "../../infra/operator-language.js";
import { AUDIO_SILENCE_SAMPLE_RATE, encodePcm16Wav } from "../../media-understanding/audio-silence.js";
import { placeKindRows, placeKindRowsFromConfig } from "../../test-utils/kind-lists.js";
import { transcribeAudioAttachments, webchatTranscribableAttachments } from "./agent-audio-transcription.js";

// The provider the operator chose for audio (Admin > Voice Models' Transcription list): one that transcribes, connected
// (above), because a row whose provider's connection cannot serve is skipped (recording-transcriber.ts, local-ai #2).
const TRANSCRIBER = "openai";
const RECORDER_CFG = {
  tools: { media: { audio: { models: [{ provider: TRANSCRIBER }] } } },
  auth: { profiles: { [`${TRANSCRIBER}:default`]: { provider: TRANSCRIBER, mode: "api_key" } } },
} as PlayerOneConfig;

// The audio models the operator chose are read into the Transcription list, as the upgrade seed does.
beforeEach(async () => {
  access.state.set("openai", "ok");
  await placeKindRowsFromConfig(RECORDER_CFG);
});

describe("transcribeAudioAttachments: the operator's language", () => {
  afterEach(() => {
    resetOperatorCardFactsForTests();
    resetOperatorLanguageForTests();
  });

  const clip = {
    content: Buffer.from("voice note").toString("base64"),
    mimeType: "audio/webm",
    fileName: "recording.webm",
  };

  async function languagesSent(params: { agentId: string; sessionKey: string }): Promise<unknown[]> {
    const transcribeFile = vi.fn(async (_params: Record<string, unknown>) => ({ text: "Hello." }));
    await transcribeAudioAttachments({
      message: "",
      attachments: [clip, clip],
      cfg: RECORDER_CFG,
      agentDir: "/tmp/agent",
      transcribeFile: transcribeFile as never,
      ...params,
    });
    expect(transcribeFile).toHaveBeenCalledTimes(2);
    return transcribeFile.mock.calls.map(([call]) => ("language" in call ? call.language : "(none)"));
  }

  it("hands every voice note the card's language as the provider's hint", async () => {
    registerOperatorCardFacts(() => ({ language: "mt" }));
    expect(await languagesSent({ agentId: "main", sessionKey: "agent:main:main" })).toEqual(["mt", "mt"]);
  });

  it("sends no language while the card has none, so the provider detects it as before", async () => {
    registerOperatorCardFacts(() => ({}));
    expect(await languagesSent({ agentId: "main", sessionKey: "agent:main:main" })).toEqual(["(none)", "(none)"]);
  });

  it("with no language on the card, sends the browser's as the hint (en-GB -> en)", async () => {
    registerOperatorCardFacts(() => ({}));
    expect(setOperatorLanguageHintForTests("en-GB")).toMatchObject({ ok: true, language: "en" });
    expect(await languagesSent({ agentId: "main", sessionKey: "agent:main:main" })).toEqual(["en", "en"]);
  });

  it("the card's language wins over the browser's", async () => {
    registerOperatorCardFacts(() => ({ language: "mt" }));
    setOperatorLanguageHintForTests("en-GB");
    expect(await languagesSent({ agentId: "main", sessionKey: "agent:main:main" })).toEqual(["mt", "mt"]);
  });

  it("sends no browser hint where the speaker is not the operator either", async () => {
    registerOperatorCardFacts(() => ({}));
    setOperatorLanguageHintForTests("en");
    expect(await languagesSent({ agentId: "jailbot", sessionKey: "agent:jailbot:aa:k" })).toEqual(["(none)", "(none)"]);
  });

  it("sends no language where the speaker is not the operator: a sandboxed agent's chat", async () => {
    registerOperatorCardFacts(() => ({ language: "mt" }));
    expect(await languagesSent({ agentId: "jailbot", sessionKey: "agent:jailbot:aa:k" })).toEqual(["(none)", "(none)"]);
  });
});

describe("transcribeAudioAttachments", () => {
  it("refuses, naming the Voice notes list, when no provider can transcribe, and sends nothing", async () => {
    await placeKindRows({});
    // Nothing connected: the seam answers not-connected for every provider.
    access.state.clear();
    const transcribeFile = vi.fn(async () => ({ text: "never" }));
    const warn = vi.fn();
    const result = await transcribeAudioAttachments({
      message: "",
      attachments: [{ content: Buffer.from("clip").toString("base64"), mimeType: "audio/webm", fileName: "clip.webm" }],
      // Nothing configured, and nothing connected in a test run.
      cfg: {} as PlayerOneConfig,
      agentDir: "/tmp/agent",
      transcribeFile: transcribeFile as never,
      log: { warn },
    });
    expect(transcribeFile).not.toHaveBeenCalled();
    expect(result.voiceTranscriptionFailed).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Voice notes list"));
    // Not the chat's pool: no pool sentence, so the sender gets the generic failure.
    expect(result.refusal).toBeUndefined();
  });

  it("says the chat's pool has no transcriber when the pool is why, naming no account", async () => {
    await placeKindRows({});
    // Every transcriber is connected, but the chat's pool holds none of them (the seam's not-in-pool).
    access.state.clear();
    access.state.set("openai", "not-in-pool" as never);
    const transcribeFile = vi.fn(async () => ({ text: "never" }));
    const result = await transcribeAudioAttachments({
      message: "",
      attachments: [{ content: Buffer.from("clip").toString("base64"), mimeType: "audio/webm", fileName: "clip.webm" }],
      cfg: {} as PlayerOneConfig,
      agentDir: "/tmp/agent",
      transcribeFile: transcribeFile as never,
    });
    expect(transcribeFile).not.toHaveBeenCalled();
    expect(result.voiceTranscriptionFailed).toBe(true);
    // The fake seam sets no pool name, as for an outsider's turn: the reason only.
    expect(result.refusal).toBe("This chat's account pool has no voice account that transcribes recordings.");
    expect(result.refusal).not.toMatch(/openai:|\(API key\)/);
  });

  it("says the chat's pool has transcription switched off when that is why, and leaves another failure generic", async () => {
    const answerIn = async (params: { transcriptionOff: boolean; outside: boolean; sandboxed?: true }) => {
      writeAccountPool({
        id: "g1",
        name: "G1",
        isDefault: false,
        accountOrder: ["openai:g1"],
        strategy: { kind: "inherit" },
        ...(params.transcriptionOff ? { disabledKinds: { transcription: true as const } } : {}),
      });
      const transcribeFile = vi.fn(async () => {
        throw new Error("Audio transcription failed (HTTP 500)");
      });
      const result = await transcribeAudioAttachments({
        message: "",
        attachments: [
          { content: Buffer.from("clip").toString("base64"), mimeType: "audio/webm", fileName: "clip.webm" },
        ],
        cfg: params.sandboxed
          ? { ...RECORDER_CFG, agents: { list: [{ id: "boxed", sandbox: { mode: "all" } }] } }
          : RECORDER_CFG,
        ...(params.sandboxed ? { sessionKey: "agent:boxed:main" } : {}),
        agentDir: "/tmp/agent",
        transcribeFile: transcribeFile as never,
        prepareAudio: async () => ({ kind: "original" }),
        turnContext: { outside: params.outside, unattended: false, poolId: "g1" },
      });
      expect(result.voiceTranscriptionFailed).toBe(true);
      return { refusal: result.refusal, tried: transcribeFile.mock.calls.length };
    };
    try {
      // The list is judged on the chat's own pool, so with the switch off nothing is tried.
      expect(await answerIn({ transcriptionOff: true, outside: false })).toEqual({
        refusal:
          "This chat's pool G1 has transcription switched off. Switch the chat's pool, or switch Transcription on for G1 under Advanced on Admin > Accounts & Pools.",
        tried: 0,
      });
      expect(await answerIn({ transcriptionOff: true, outside: true })).toEqual({
        refusal: "This chat's account pool has transcription switched off.",
        tried: 0,
      });
      // The refusal is saved in the chat, where a sandboxed agent reads it: no pool name, the owner's own note included.
      expect(await answerIn({ transcriptionOff: true, outside: false, sandboxed: true })).toEqual({
        refusal: "This chat's account pool has transcription switched off.",
        tried: 0,
      });
      expect(await answerIn({ transcriptionOff: false, outside: false })).toEqual({ refusal: undefined, tried: 1 });
    } finally {
      deleteAccountPool("g1");
    }
  });

  it("uses the shared media transcriber, preserves order, and removes temp files", async () => {
    const seenPaths: string[] = [];
    const transcribeFile = vi.fn(
      async (params: {
        filePath: string;
        cfg: PlayerOneConfig;
        agentDir?: string;
        mime?: string;
        provider: string;
        model?: string;
      }) => {
        seenPaths.push(params.filePath);
        const bytes = await fs.readFile(params.filePath, "utf8");
        return { text: bytes === "first clip" ? "First words." : "Second words." };
      },
    );
    const cfg = RECORDER_CFG;

    const result = await transcribeAudioAttachments({
      message: "<chat-attachments>[]</chat-attachments>",
      attachments: [
        {
          content: Buffer.from("first clip").toString("base64"),
          mimeType: "audio/webm",
          fileName: "first.webm",
        },
        {
          content: Buffer.from("image").toString("base64"),
          mimeType: "image/png",
          fileName: "image.png",
        },
        {
          content: Buffer.from("second clip").toString("base64"),
          mimeType: "audio/mp4",
          fileName: "second.m4a",
        },
      ],
      cfg,
      agentDir: "C:/state/agents/main/agent",
      transcribeFile,
    });

    expect(transcribeFile).toHaveBeenCalledTimes(2);
    expect(transcribeFile).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        cfg,
        agentDir: "C:/state/agents/main/agent",
        mime: "audio/webm",
        provider: TRANSCRIBER,
      }),
    );
    expect(transcribeFile).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        cfg,
        agentDir: "C:/state/agents/main/agent",
        mime: "audio/mp4",
        provider: TRANSCRIBER,
      }),
    );
    // The operator's entry names no model, so none is sent: the media runner reads the provider's catalogue default.
    for (const [call] of transcribeFile.mock.calls) {
      expect(call).not.toHaveProperty("model");
    }
    expect(result.message).toBe("First words.\n\nSecond words.\n\n<chat-attachments>[]</chat-attachments>");
    expect(result.nonAudioAttachments).toEqual([
      expect.objectContaining({ mimeType: "image/png", fileName: "image.png" }),
    ]);
    for (const filePath of seenPaths) {
      await expect(fs.access(filePath)).rejects.toThrow();
    }
  });

  it("removes the legacy audio placeholder when a transcript succeeds", async () => {
    const result = await transcribeAudioAttachments({
      message: "[Audio message]",
      attachments: [
        {
          content: Buffer.from("clip").toString("base64"),
          mimeType: "audio/webm",
          fileName: "clip.webm",
        },
      ],
      cfg: RECORDER_CFG,
      agentDir: "C:/state/agents/main/agent",
      transcribeFile: async () => ({ text: "Spoken request." }),
    });

    expect(result.message).toBe("Spoken request.");
  });

  it("reports a failed voice transcription instead of sending the placeholder to the agent", async () => {
    const result = await transcribeAudioAttachments({
      message: "[Audio message]",
      attachments: [
        {
          content: Buffer.from("clip").toString("base64"),
          mimeType: "audio/webm",
          fileName: "clip.webm",
        },
      ],
      cfg: RECORDER_CFG,
      agentDir: "C:/state/agents/main/agent",
      transcribeFile: async () => {
        throw new Error("missing Groq credential");
      },
    });

    expect(result).toEqual({
      message: "[Audio message]",
      nonAudioAttachments: [],
      voiceTranscriptionFailed: true,
    });
  });
});

describe("transcribeAudioAttachments workspace references", () => {
  it("decodes a recording from its workspace path without copying it", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "voice-ref-"));
    try {
      const relative = "attachments/2026/aug/10/recording.webm";
      const filePath = path.join(root, ...relative.split("/"));
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, "spoken words");
      const size = (await fs.stat(filePath)).size;

      let transcribedFrom: string | undefined;
      const result = await transcribeAudioAttachments({
        message: "",
        attachments: [
          {
            mimeType: "audio/webm",
            fileName: "recording.webm",
            workspaceId: "workspace-test",
            path: relative,
            size,
          },
        ],
        cfg: RECORDER_CFG,
        workspaceRoot: root,
        transcribeFile: async ({ filePath: seen }) => {
          transcribedFrom = seen;
          return { text: "Steer the run." };
        },
      });

      // Read in place: the transcriber sees the workspace file itself, not a
      // temp copy, because the bytes never travelled through the request.
      expect(transcribedFrom).toBe(await fs.realpath(filePath));
      expect(result.message).toBe("Steer the run.");
      expect(result.voiceTranscriptionFailed).toBeUndefined();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("passes a reference through untouched when no workspace root is known", async () => {
    const transcribeFile = vi.fn(async () => ({ text: "should not run" }));
    const attachment = {
      mimeType: "audio/webm",
      fileName: "recording.webm",
      workspaceId: "workspace-test",
      path: "attachments/recording.webm",
      size: 12,
    };

    const result = await transcribeAudioAttachments({
      message: "keep me",
      attachments: [attachment],
      cfg: RECORDER_CFG,
      transcribeFile,
    });

    expect(transcribeFile).not.toHaveBeenCalled();
    expect(result.message).toBe("keep me");
    expect(result.nonAudioAttachments).toEqual([attachment]);
  });
});

describe("transcribeAudioAttachments raw RPC shape", () => {
  it("decodes a reference recording that chat attachment normalisation would drop", async () => {
    // Regression: the normaliser keeps only `content` and filters out anything
    // without it, so a steered voice note reached the agent as a silent file.
    // The transcriber must be fed the raw attachments, which keep the
    // reference fields.
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "voice-raw-"));
    try {
      const relative = "attachments/steered.webm";
      const filePath = path.join(root, ...relative.split("/"));
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, "mid turn words");

      const result = await transcribeAudioAttachments({
        message: "<chat-attachments>[]</chat-attachments>",
        attachments: [
          {
            type: "audio",
            mimeType: "audio/webm",
            fileName: "steered.webm",
            workspaceId: "workspace-test",
            path: relative,
            size: (await fs.stat(filePath)).size,
          },
        ],
        cfg: RECORDER_CFG,
        workspaceRoot: root,
        transcribeFile: async () => ({ text: "Stop and look at this." }),
      });

      expect(result.message).toContain("Stop and look at this.");
      expect(result.voiceTranscriptionFailed).toBeUndefined();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe("webchatTranscribableAttachments", () => {
  const recording = {
    mimeType: "audio/webm;codecs=opus",
    fileName: "recording.webm",
    workspaceId: "workspace-test",
    path: "attachments/recording.webm",
    origin: "voice-recorder",
  };
  const paperclipAudio = {
    mimeType: "audio/mp4",
    fileName: "interview.m4a",
    workspaceId: "workspace-test",
    path: "attachments/interview.m4a",
  };

  it("keeps a microphone recording, whose transcript is the message", () => {
    expect(webchatTranscribableAttachments([recording])).toEqual([recording]);
  });

  it("refuses paperclip audio, so the gateway cannot transcribe it uninvited", () => {
    // The policy used to live only in the browser. Enforcing it here means a
    // caller that forwards a paperclip reference cannot bill the operator for
    // a transcription nobody asked for.
    expect(webchatTranscribableAttachments([paperclipAudio])).toEqual([]);
  });

  it("leaves inline audio and non-audio alone", () => {
    // Inline base64 audio belongs to channels and extensions, whose own
    // surfaces decide what to send for transcription.
    const inline = { mimeType: "audio/ogg", content: "YmFzZTY0" };
    const image = { mimeType: "image/png", workspaceId: "w", path: "a.png" };
    expect(webchatTranscribableAttachments([inline, image])).toEqual([inline, image]);
  });

  it("keeps the recording out of a mixed batch's rejection", () => {
    expect(webchatTranscribableAttachments([recording, paperclipAudio])).toEqual([recording]);
  });
});

describe("transcribeAudioAttachments: the turn a recording is transcribed for (T-1207)", () => {
  const clip = {
    content: Buffer.from("voice note").toString("base64"),
    mimeType: "audio/webm",
    fileName: "recording.webm",
  };

  async function turnSeen(turnContext?: { unattended: boolean; outside: boolean }): Promise<unknown> {
    let seen: unknown = "not called";
    const transcribeFile = vi.fn(async (_params: Record<string, unknown>) => {
      seen = currentTurnUseScope() ?? null;
      return { text: "Hello." };
    });
    await transcribeAudioAttachments({
      message: "",
      attachments: [clip],
      cfg: RECORDER_CFG,
      agentDir: "/tmp/agent",
      agentId: "main",
      sessionKey: "agent:main:main",
      transcribeFile: transcribeFile as never,
      ...(turnContext ? { turnContext } : {}),
    });
    return seen;
  }

  it("transcribes in the turn its door read: the operator's recording inside, an outsider's outside", async () => {
    expect(await turnSeen({ unattended: false, outside: false })).toEqual({ unattended: false, outside: false });
    expect(await turnSeen({ unattended: false, outside: true })).toEqual({ unattended: false, outside: true });
  });

  it("with no turn read, holds no scope of its own, so the key doors judge an unknown turn", async () => {
    expect(await turnSeen()).toBeNull();
  });
});

describe("transcribeAudioAttachments: trailing silence trim & no-speech skip (T-1212)", () => {
  function makeTonePcm16(durationMs: number, amplitude: number): Buffer {
    const samples = Math.round((durationMs / 1_000) * AUDIO_SILENCE_SAMPLE_RATE);
    const buf = Buffer.alloc(samples * 2);
    for (let i = 0; i < samples; i += 1) {
      const s = Math.sin((2 * Math.PI * 440 * i) / AUDIO_SILENCE_SAMPLE_RATE) * amplitude;
      buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, s)) * 32_767), i * 2);
    }
    return buf;
  }

  it("trims trailing silence on a voice note before transcribing and logs trimmedMs without modifying the workspace file", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "voice-trim-"));
    try {
      const relative = "attachments/ends-in-silence.wav";
      const filePath = path.join(root, ...relative.split("/"));
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const originalWav = encodePcm16Wav(
        Buffer.concat([makeTonePcm16(1_000, 0.16), Buffer.alloc(AUDIO_SILENCE_SAMPLE_RATE * 2 * 2)]),
      );
      await fs.writeFile(filePath, originalWav);

      let transcribedBytes = 0;
      let transcribedPath = "";
      const info = vi.fn();
      const result = await transcribeAudioAttachments({
        message: "",
        attachments: [
          {
            mimeType: "audio/wav",
            fileName: "ends-in-silence.wav",
            workspaceId: "workspace-test",
            path: relative,
            size: originalWav.byteLength,
          },
        ],
        cfg: RECORDER_CFG,
        workspaceRoot: root,
        log: { info },
        transcribeFile: async ({ filePath: seen }) => {
          transcribedPath = seen;
          transcribedBytes = (await fs.stat(seen)).size;
          return { text: "Voice note text.", provider: "openai", model: "gpt-transcribe" };
        },
      });

      expect(result.message).toBe("Voice note text.");
      expect(transcribedBytes).toBeLessThan(originalWav.byteLength / 2);
      // Workspace original remains untouched and temp trimmed file is cleaned up.
      expect((await fs.stat(filePath)).size).toBe(originalWav.byteLength);
      await expect(fs.access(transcribedPath)).rejects.toThrow();
      expect(info).toHaveBeenCalledWith(expect.stringMatching(/trimmedMs=[1-9]\d*/));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("skips transcribing a pure-silence voice note and logs skipped=no_speech", async () => {
    const silenceWav = encodePcm16Wav(Buffer.alloc(AUDIO_SILENCE_SAMPLE_RATE * 2 * 2));
    const transcribeFile = vi.fn(async () => ({ text: "Thank you." }));
    const info = vi.fn();

    const result = await transcribeAudioAttachments({
      message: "[Audio message]",
      attachments: [
        {
          content: silenceWav.toString("base64"),
          mimeType: "audio/wav",
          fileName: "silence.wav",
        },
      ],
      cfg: RECORDER_CFG,
      agentDir: "/tmp/agent",
      log: { info },
      transcribeFile: transcribeFile as never,
    });

    expect(transcribeFile).not.toHaveBeenCalled();
    expect(result.voiceTranscriptionFailed).toBe(true);
    expect(info).toHaveBeenCalledWith(expect.stringContaining("skipped=no_speech"));
  });
});
