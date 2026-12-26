import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect } from "vitest";
import {
  HARNESS_REFUSAL_FIELD,
  convertToThreadMessages,
  extractSeedMeta,
  mapRawChatMessages,
  type RawChatMessage,
  type UiSystemTimelineEntry,
} from "@/lib/message-converter";
import { extractAudioParts, extractImageParts } from "@/components/assistant-ui/thread/message-helpers";
import { wrapSayBlock } from "@/components/assistant-ui/thread/parsing";
import { hydrateMediaPathBlocks } from "@/lib/chat-attachment-row";
import type { CompactionEpisode } from "@/lib/compaction-episode";
import { withHiddenKickoff } from "@/lib/hiddenKickoff";
import { localizeInstantsInText } from "@/lib/modelAvailability";

const scheduledToolsLoadResult = JSON.stringify({
  status: "ok",
  loaded: ["web_search"],
  toolsets: ["web"],
  autoBump: { scheduled: true, remaining: 4, batched: false },
});

function toolsLoadRun(options?: {
  result?: string;
  isError?: boolean;
  marker?: string;
}): RawChatMessage[] {
  return [
    {
      role: "assistant",
      content: [
        { type: "text", text: "Loading tools." },
        { type: "toolCall", id: "load-1", name: "tools_load", arguments: { toolsets: ["web"] } },
      ],
      messageId: "assistant-load",
      transcriptSeqs: [10],
    },
    {
      role: "toolResult",
      content: [{ type: "text", text: options?.result ?? scheduledToolsLoadResult }],
      toolCallId: "load-1",
      toolName: "tools_load",
      isError: options?.isError ?? false,
      messageId: "tools-result",
      transcriptSeqs: [11],
    },
    {
      role: "user",
      content: options?.marker ?? [
        {
          type: "text",
          text: '[[oc:tools-loaded]] {"toolsets":["web"],"tools":["web_search"],"bumpsRemaining":4}',
        },
      ],
      messageId: "tools-continuation",
      transcriptSeqs: [12],
    },
    {
      role: "assistant",
      content: [{ type: "text", text: "web_search is ready." }],
      messageId: "assistant-finish",
      transcriptSeqs: [13],
    },
  ];
}

describe("message-converter hidden input acknowledgements", () => {
  it("folds a hidden kickoff delivery receipt onto the following visible row", () => {
    const mapped = mapRawChatMessages([
      {
        role: "user",
        content: withHiddenKickoff("Begin onboarding."),
        __playerOne: {
          id: "hidden-row",
          seq: 1,
          clientMessageId: "hidden-client",
        },
      },
      {
        role: "assistant",
        content: "Hello.",
        __playerOne: { id: "visible-row", seq: 2 },
      },
    ]);

    expect(mapped).toHaveLength(1);
    expect(mapped[0]).toMatchObject({
      content: "Hello.",
      coveredSeqs: [1],
      coveredClientIds: ["hidden-client"],
      coveredHiddenInputs: ["hidden-kickoff"],
    });
  });
});

describe("message-converter transcript entry locators", () => {
  it("threads runtime entry stamps into rendered card metadata", () => {
    const raw = {
      role: "user",
      content: "Find this exact message.",
      __playerOne: {
        id: "entry-user-7",
        seq: 7,
        ts: 1_759_320_123_456,
        turnNo: 4,
      },
    };

    const mapped = mapRawChatMessages([raw]);
    expect(mapped[0].entryLocators).toEqual([{
      entryId: "entry-user-7",
      entryTs: 1_759_320_123_456,
      turnNo: 4,
    }]);
    expect(extractSeedMeta(raw).entryLocators).toEqual(mapped[0].entryLocators);
    expect(convertToThreadMessages(mapped)[0].metadata?.custom?.entryLocators).toEqual(
      mapped[0].entryLocators,
    );
  });

  it("retains every exact entry when tool results and assistant continuations merge", () => {
    const out = convertToThreadMessages([
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "lookup", arguments: {} }],
        messageId: "entry-assistant-1",
        transcriptSeqs: [10],
        entryLocators: [{ entryId: "entry-assistant-1", entryTs: 1_000, turnNo: 5 }],
      },
      {
        role: "toolResult",
        content: [{ type: "text", text: "found" }],
        toolCallId: "call-1",
        toolName: "lookup",
        messageId: "entry-tool-1",
        transcriptSeqs: [11],
        entryLocators: [{ entryId: "entry-tool-1", entryTs: 1_100, turnNo: 5 }],
      },
      {
        role: "assistant",
        content: "Here it is.",
        messageId: "entry-assistant-2",
        transcriptSeqs: [12],
        entryLocators: [{ entryId: "entry-assistant-2", entryTs: 1_200, turnNo: 5 }],
      },
    ]);

    expect(out).toHaveLength(1);
    expect(out[0].metadata?.custom?.entryLocators).toEqual([
      { entryId: "entry-assistant-1", entryTs: 1_000, turnNo: 5 },
      { entryId: "entry-tool-1", entryTs: 1_100, turnNo: 5 },
      { entryId: "entry-assistant-2", entryTs: 1_200, turnNo: 5 },
    ]);
  });

  it("sums usage over the calls it folds and keeps the last call's own prompt", () => {
    // Five tool steps of a 48k prompt pay ~112k of uncached input in total; the
    // merged buckets say what was paid, `calls` and `last` say what the model
    // last saw (operator, 2026-09-16: "112.8k in" read as one prompt).
    const out = convertToThreadMessages([
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "lookup", arguments: {} }],
        messageId: "usage-fold-1",
        transcriptSeqs: [20],
        usage: { input: 33_569, output: 59, cacheRead: 512, cacheWrite: 0 },
      },
      {
        role: "toolResult",
        content: [{ type: "text", text: "found" }],
        toolCallId: "call-1",
        toolName: "lookup",
        messageId: "usage-fold-tool",
        transcriptSeqs: [21],
      },
      {
        role: "assistant",
        content: "Done.",
        messageId: "usage-fold-2",
        transcriptSeqs: [22],
        usage: { input: 14_749, output: 68, cacheRead: 33_920, cacheWrite: 0 },
      },
    ]);

    expect(out).toHaveLength(1);
    expect(out[0].metadata?.custom?.usage).toEqual({
      input: 48_318,
      output: 127,
      cacheRead: 34_432,
      cacheWrite: 0,
      calls: 2,
      last: { input: 14_749, cacheRead: 33_920, cacheWrite: 0 },
    });
  });

  it("invalidates the converter cache when locator metadata changes", () => {
    const message: RawChatMessage = {
      role: "assistant",
      content: "Stable text.",
      messageId: "locator-cache-row",
      transcriptSeqs: [15],
      entryLocators: [{ entryId: "locator-cache-row", entryTs: 1_500, turnNo: 6 }],
    };
    const first = convertToThreadMessages([message]);
    message.entryLocators = [{ entryId: "locator-cache-row", entryTs: 1_500, turnNo: 7 }];
    const updated = convertToThreadMessages([message]);

    expect(updated).not.toBe(first);
    expect(updated[0]).not.toBe(first[0]);
    expect(updated[0].metadata?.custom?.entryLocators).toEqual(message.entryLocators);
  });
});

describe("message-converter tools_load continuation grouping", () => {
  it("keeps a scheduled tools load and its automatic follow-up in one assistant group", () => {
    const out = convertToThreadMessages(toolsLoadRun());

    expect(out).toHaveLength(1);
    expect(out[0].role).toBe("assistant");
    expect(out[0].content).toMatchObject([
      { type: "text", text: "Loading tools." },
      {
        type: "tool-call",
        toolCallId: "load-1",
        toolName: "tools_load",
        result: scheduledToolsLoadResult,
        isError: false,
      },
      { type: "text", text: "web_search is ready." },
    ]);
    expect(out[0].metadata?.custom?.transcriptSeqs).toEqual([10, 11, 13]);
    expect(JSON.stringify(out[0].content)).not.toContain("[[oc:tools-loaded]]");

    // The structural pass must retain the converter's streaming cache wins.
    expect(convertToThreadMessages(toolsLoadRun())).toBe(out);
  });

  it("keeps the visual group identity while later transcript rows join it", () => {
    const firstTurn = convertToThreadMessages(toolsLoadRun().slice(0, 1));
    const withToolResult = convertToThreadMessages(toolsLoadRun().slice(0, 2));
    const withContinuation = convertToThreadMessages(toolsLoadRun());

    expect(firstTurn[0].id).toBe("msg-seq-10");
    expect(withToolResult[0].id).toBe(firstTurn[0].id);
    expect(withContinuation[0].id).toBe(firstTurn[0].id);
    // Stable identity must not freeze the card. Its converted object and
    // visible content still update as new rows arrive.
    expect(withToolResult[0]).not.toBe(firstTurn[0]);
    expect(withContinuation[0]).not.toBe(withToolResult[0]);
    expect(JSON.stringify(withContinuation[0].content)).toContain("web_search is ready.");
  });

  it("hides the duplicate continuation while the final assistant turn is still pending", () => {
    const out = convertToThreadMessages(toolsLoadRun().slice(0, 3));

    expect(out).toHaveLength(1);
    expect(out[0].role).toBe("assistant");
    expect(JSON.stringify(out[0].content)).toContain("tools_load");
  });

  it("keeps failed and unscheduled loads as boundaries", () => {
    const failed = convertToThreadMessages(toolsLoadRun({ isError: true }));
    expect(failed.map((message) => message.role)).toEqual(["assistant", "user", "assistant"]);

    const unscheduledResult = JSON.stringify({
      status: "ok",
      loaded: [],
      toolsets: ["web"],
      autoBump: { scheduled: false, remaining: 4, skipped: "noop" },
    });
    const unscheduled = convertToThreadMessages(toolsLoadRun({ result: unscheduledResult }));
    expect(unscheduled.map((message) => message.role)).toEqual(["assistant", "user", "assistant"]);
  });

  it("keeps malformed and window-start markers as boundaries", () => {
    const malformed = convertToThreadMessages(
      toolsLoadRun({
        marker: "[[oc:tools-loaded]] not-json",
      }),
    );
    expect(malformed.map((message) => message.role)).toEqual(["assistant", "user", "assistant"]);

    const windowStart = convertToThreadMessages(toolsLoadRun().slice(2));
    expect(windowStart.map((message) => message.role)).toEqual(["user", "assistant"]);
  });

  it("never merges across a real user or system message after the continuation", () => {
    const run = toolsLoadRun();
    run.splice(3, 0, {
      role: "user",
      content: "One more requirement.",
      messageId: "real-user",
      transcriptSeqs: [14],
    });
    const withUser = convertToThreadMessages(run);
    expect(withUser.map((message) => message.role)).toEqual(["assistant", "user", "assistant"]);

    const withSystem = toolsLoadRun();
    withSystem.splice(3, 0, {
      role: "system",
      content: "Switched model",
      modelChange: { provider: "anthropic", modelId: "claude-opus" },
      messageId: "model-change",
      transcriptSeqs: [15],
    });
    const converted = convertToThreadMessages(withSystem);
    expect(converted.map((message) => message.role)).toEqual(["assistant", "assistant"]);
    expect(converted[0].metadata?.custom?.timelineAfter).toMatchObject([
      { custom: { modelChange: { provider: "anthropic", modelId: "claude-opus" } } },
    ]);
  });
});

describe("message-converter oversized history", () => {
  it("keeps an omitted history result attached to its tool call as structured state", () => {
    const mapped = mapRawChatMessages([
      {
        role: "assistant",
        content: [
          { type: "text", text: "Loading a skill." },
          {
            type: "toolCall",
            id: "load-large-skill",
            name: "skills_load",
            arguments: { names: ["large-skill"] },
          },
        ],
        __playerOne: { id: "assistant-large-skill", seq: 510 },
      },
      {
        role: "toolResult",
        toolCallId: "load-large-skill",
        toolName: "skills_load",
        content: [{ type: "text", text: "[chat.history omitted: message too large]" }],
        __playerOne: {
          id: "result-large-skill",
          seq: 511,
          truncated: true,
          reason: "oversized",
          bytes: 172_460,
        },
      },
    ]);

    expect(mapped[1].toolResultOmission).toEqual({
      type: "tool-result-omission",
      reason: "oversized",
      bytes: 172_460,
    });

    const converted = convertToThreadMessages(mapped);
    expect(converted).toHaveLength(1);
    expect(converted[0].content).toMatchObject([
      { type: "text", text: "Loading a skill." },
      {
        type: "tool-call",
        toolCallId: "load-large-skill",
        toolName: "skills_load",
        result: {
          type: "tool-result-omission",
          reason: "oversized",
          bytes: 172_460,
        },
      },
    ]);
    expect(JSON.stringify(converted[0].content)).not.toContain(
      "[chat.history omitted: message too large]",
    );
  });

  it("routes an oversized assistant row to a structured system widget", () => {
    const mapped = mapRawChatMessages([
      {
        role: "assistant",
        content: [{ type: "text", text: "[chat.history omitted: message too large]" }],
        __playerOne: {
          id: "large-assistant-message",
          seq: 512,
          truncated: true,
          reason: "oversized",
          bytes: 180_000,
        },
      },
    ]);

    expect(mapped[0]).toMatchObject({
      role: "system",
      historyOmission: {
        type: "chat-history-omission",
        reason: "oversized",
        originalRole: "assistant",
        bytes: 180_000,
      },
    });

    const converted = convertToThreadMessages(mapped);
    expect(converted).toHaveLength(1);
    expect(converted[0]).toMatchObject({
      role: "system",
      content: "",
      metadata: {
        custom: {
          historyOmission: {
            type: "chat-history-omission",
            reason: "oversized",
            originalRole: "assistant",
            bytes: 180_000,
          },
        },
      },
    });
    expect(JSON.stringify(converted[0])).not.toContain(
      "[chat.history omitted: message too large]",
    );
  });

  it("recognises the exact legacy placeholder without structured metadata", () => {
    const mapped = mapRawChatMessages([
      {
        role: "user",
        content: "[chat.history omitted: message too large]",
      },
    ]);

    expect(mapped[0]).toMatchObject({
      role: "system",
      historyOmission: {
        type: "chat-history-omission",
        reason: "oversized",
        originalRole: "user",
      },
    });
  });
});

describe("message-converter audio_say presentation", () => {
  const spokenText = "Malta sun warms honey-coloured stone while the harbour moves slowly below.";
  const canonicalAudioTag =
    '<audio controls data-compact="1" data-autoplay="1" src="workspace://voice-workspace/audio/malta.mp3"></audio>';
  const renderedAudioTag = canonicalAudioTag.replace("<audio", '<audio data-audio-say-result="1"');
  const spokenQuote = wrapSayBlock(spokenText);

  function audioSayCall(prelude: string, id: string, seq: number): RawChatMessage {
    return {
      role: "assistant",
      content: [
        { type: "text", text: prelude },
        {
          type: "toolCall",
          id,
          name: "audio_say",
          arguments: { text: spokenText, filename: "malta" },
        },
      ],
      messageId: `audio-call-${seq}`,
      transcriptSeqs: [seq],
    };
  }

  function audioSayResult(
    id: string,
    seq: number,
    result: Record<string, unknown>,
  ): RawChatMessage {
    return {
      role: "toolResult",
      content: [{ type: "text", text: JSON.stringify(result) }],
      toolCallId: id,
      toolName: "audio_say",
      messageId: `audio-result-${seq}`,
      transcriptSeqs: [seq],
    };
  }

  it("hides a generated-looking tag before the streamed tool call arrives", () => {
    const guessedTag =
      '<audio controls data-compact="1" data-autoplay="1" src="workspace://voice-workspace/audio/streaming.mp3"></audio>';
    const out = convertToThreadMessages([
      {
        role: "assistant",
        content: [{ type: "text", text: `Still streaming.\n\n${guessedTag}` }],
        messageId: "audio-before-call",
        transcriptSeqs: [7_991],
      },
    ]);
    const manual = convertToThreadMessages([
      {
        role: "assistant",
        content: '<audio controls src="https://media.example.test/manual.mp3"></audio>',
        messageId: "manual-audio",
        transcriptSeqs: [7_992],
      },
    ]);

    expect(JSON.stringify(out)).toContain("Still streaming.");
    expect(JSON.stringify(out)).not.toContain("<audio");
    expect(JSON.stringify(manual)).toContain("manual.mp3");
  });

  it("introduces the player only when the streaming call gains a successful result", () => {
    const guessedTag =
      '<audio controls data-autoplay="1" src="workspace://voice-workspace/audio/stream-race.mp3"></audio>';
    const pendingCall = audioSayCall(`Still streaming.\n\n${guessedTag}`, "say-stream-race", 7_995);
    const beforeCall = convertToThreadMessages([
      {
        ...pendingCall,
        content: [{ type: "text", text: `Still streaming.\n\n${guessedTag}` }],
      },
    ]);
    const withCall = convertToThreadMessages([pendingCall]);
    const completed = convertToThreadMessages([
      pendingCall,
      audioSayResult("say-stream-race", 7_996, { audioTag: canonicalAudioTag }),
    ]);

    expect(JSON.stringify(beforeCall)).not.toContain("<audio");
    expect(JSON.stringify(withCall)).not.toContain("<audio");
    const completedContent = completed[0].content as readonly { type: string; text?: string }[];
    expect(completedContent).toContainEqual({ type: "text", text: renderedAudioTag });
    expect(completed[0].id).toBe(beforeCall[0].id);
    expect(completed[0]).not.toBe(beforeCall[0]);
  });

  it("does not render a model-predicted player before the tool succeeds", () => {
    const guessedTag =
      '<audio controls src="workspace://voice-workspace/audio/guessed.mp3"></audio>';
    const out = convertToThreadMessages([
      audioSayCall(`A little thing about Malta.\n\n${guessedTag}`, "say-pending", 8_001),
    ]);

    expect(JSON.stringify(out)).toContain("A little thing about Malta.");
    expect(JSON.stringify(out)).not.toContain("<audio");
  });

  it("replaces model-authored audio with the completed tool result", () => {
    const guessedTag =
      '<audio controls data-caption="A title" src="workspace://voice-workspace/audio/guessed.mp3"></audio>';
    const out = convertToThreadMessages([
      audioSayCall(`A little thing about Malta.\n\n${guessedTag}`, "say-success", 8_011),
      audioSayResult("say-success", 8_012, { audioTag: canonicalAudioTag }),
      {
        role: "assistant",
        content: [{ type: "text", text: spokenText }],
        messageId: "audio-finish-8013",
        transcriptSeqs: [8_013],
      },
    ]);

    const content = out[0].content as readonly {
      type: string;
      text?: string;
      toolCallId?: string;
    }[];
    const textParts = content.filter((part) => part.type === "text").map((part) => part.text ?? "");
    const visibleText = textParts.filter((text) => !text.includes("<audio")).join("\n");
    const playerParts = textParts.filter((text) => text.includes("<audio"));
    const toolCallIndex = content.findIndex((part) => part.toolCallId === "say-success");
    const playerIndex = content.findIndex((part) => part.text === renderedAudioTag);
    const finalTranscriptIndex = content.findIndex((part) => part.text === spokenQuote);

    expect(playerParts).toEqual([renderedAudioTag]);
    expect(visibleText.split(spokenText)).toHaveLength(2);
    expect(JSON.stringify(out)).not.toContain("guessed.mp3");
    expect(toolCallIndex).toBeLessThan(playerIndex);
    expect(playerIndex).toBeLessThan(finalTranscriptIndex);
  });

  it("places the automatic player immediately after the tool call and before reply text", () => {
    const out = convertToThreadMessages([
      audioSayCall("", "say-first", 8_015),
      audioSayResult("say-first", 8_016, { audioTag: canonicalAudioTag }),
      {
        role: "assistant",
        content: [{ type: "text", text: spokenText }],
        messageId: "audio-finish-8017",
        transcriptSeqs: [8_017],
      },
    ]);

    const content = out[0].content as readonly {
      type: string;
      text?: string;
      toolCallId?: string;
    }[];
    const toolCallIndex = content.findIndex((part) => part.toolCallId === "say-first");
    const playerIndex = content.findIndex((part) => part.text === renderedAudioTag);
    const transcriptIndex = content.findIndex((part) => part.text === spokenQuote);

    expect(playerIndex).toBe(toolCallIndex + 1);
    expect(playerIndex).toBeLessThan(transcriptIndex);
    expect(renderedAudioTag).not.toContain("data-caption");
  });

  // #78: what audio_say spoke is in the voice quote; what the agent adds is text.
  it("quotes the spoken words after the player and keeps the agent's own text as text", () => {
    const out = convertToThreadMessages([
      audioSayCall("", "say-no-transcript", 8_021),
      audioSayResult("say-no-transcript", 8_022, { audioTag: canonicalAudioTag }),
      {
        role: "assistant",
        content: [{ type: "text", text: "Done." }],
        messageId: "audio-finish-8023",
        transcriptSeqs: [8_023],
      },
    ]);

    const content = out[0].content as readonly { type: string; text?: string }[];
    const playerIndex = content.findIndex((part) => part.text === renderedAudioTag);
    const quoteIndex = content.findIndex((part) => part.text === spokenQuote);
    const addedIndex = content.findIndex((part) => part.text === "Done.");
    expect(quoteIndex).toBe(playerIndex + 1);
    expect(addedIndex).toBeGreaterThan(quoteIndex);
  });

  it("quotes the spoken words when the reply has no text of its own", () => {
    const out = convertToThreadMessages([
      audioSayCall("", "say-only", 8_025),
      audioSayResult("say-only", 8_026, { audioTag: canonicalAudioTag }),
    ]);

    const content = out[0].content as readonly { type: string; text?: string }[];
    expect(content.filter((part) => part.type === "text").map((part) => part.text)).toEqual([
      renderedAudioTag,
      spokenQuote,
    ]);
  });

  it("turns a reply's repeat of the spoken words into the quote, once, and keeps what follows", () => {
    const added = "The **full plan** is in `script.md`.";
    const out = convertToThreadMessages([
      audioSayCall("", "say-repeated", 8_027),
      audioSayResult("say-repeated", 8_028, { audioTag: canonicalAudioTag }),
      {
        role: "assistant",
        // Formatting does not stop the match: the repeat is the same words.
        content: [{ type: "text", text: `${spokenText.replace("Malta", "**Malta**")}\n\n${added}` }],
        messageId: "audio-finish-8029",
        transcriptSeqs: [8_029],
      },
    ]);

    const texts = (out[0].content as readonly { type: string; text?: string }[])
      .filter((part) => part.type === "text")
      .map((part) => part.text);
    expect(texts).toEqual([renderedAudioTag, `${spokenQuote}\n\n${added}`]);
  });

  it("leaves a reply that only mentions the spoken words inside a longer paragraph as text", () => {
    const sentence = `As I said: ${spokenText} That is all.`;
    const out = convertToThreadMessages([
      audioSayCall("", "say-inline", 8_030),
      audioSayResult("say-inline", 8_031, { audioTag: canonicalAudioTag }),
      {
        role: "assistant",
        content: [{ type: "text", text: sentence }],
        messageId: "audio-finish-8032",
        transcriptSeqs: [8_032],
      },
    ]);

    const texts = (out[0].content as readonly { type: string; text?: string }[])
      .filter((part) => part.type === "text")
      .map((part) => part.text);
    expect(texts).toEqual([renderedAudioTag, spokenQuote, sentence]);
  });

  it("keeps failed tool results player-free", () => {
    const guessedTag =
      '<audio controls src="workspace://voice-workspace/audio/failed.mp3"></audio>';
    const out = convertToThreadMessages([
      audioSayCall(guessedTag, "say-failed", 8_031),
      audioSayResult("say-failed", 8_032, { error: "provider_failed", message: "No audio." }),
    ]);

    expect(JSON.stringify(out)).not.toContain("<audio");
  });
});

describe("message-converter in-place updates", () => {
  it("updates an existing message without changing its UI identity", () => {
    const original = convertToThreadMessages([
      {
        role: "assistant",
        content: "Earlier answer.",
        messageId: "old-answer",
        transcriptSeqs: [7_010],
      },
    ]);
    const updated = convertToThreadMessages([
      {
        role: "assistant",
        content: "Earlier answer, now corrected.",
        messageId: "old-answer",
        transcriptSeqs: [7_010],
      },
    ]);

    expect(updated[0].id).toBe(original[0].id);
    expect(updated[0]).not.toBe(original[0]);
    expect(JSON.stringify(updated[0].content)).toContain("now corrected");
  });

  it("refreshes footer metadata without changing message identity", () => {
    const original = convertToThreadMessages([
      {
        role: "assistant",
        content: "Same answer.",
        messageId: "metadata-update",
        transcriptSeqs: [7_015],
        provider: "anthropic",
        model: "claude-opus-4-8",
        usage: { input: 1_000, output: 100 },
      },
    ]);
    const updated = convertToThreadMessages([
      {
        role: "assistant",
        content: "Same answer.",
        messageId: "metadata-update",
        transcriptSeqs: [7_015],
        provider: "openrouter",
        model: "anthropic/claude-opus-4.8",
        usage: { input: 100, output: 100, cacheRead: 900 },
      },
    ]);

    expect(updated[0].id).toBe(original[0].id);
    expect(updated[0]).not.toBe(original[0]);
    expect(updated[0].metadata?.custom).toMatchObject({
      provider: "openrouter",
      model: "anthropic/claude-opus-4.8",
      usage: { input: 100, output: 100, cacheRead: 900 },
    });
  });

  it("refreshes cumulative usage without changing message identity", () => {
    const base = {
      role: "assistant" as const,
      content: "Same answer.",
      messageId: "accounting-update",
      transcriptSeqs: [7_016],
      usage: { input: 100, output: 20, cacheRead: 900 },
    };
    const original = convertToThreadMessages([
      {
        ...base,
        usageAccounting: {
          version: 1,
          epoch: 0,
          sinceCompaction: { input: 100, output: 20, cacheRead: 900, cacheWrite: 0 },
        },
      },
    ]);
    const updated = convertToThreadMessages([
      {
        ...base,
        usageAccounting: {
          version: 1,
          epoch: 0,
          sinceCompaction: { input: 200, output: 40, cacheRead: 1_800, cacheWrite: 0 },
        },
      },
    ]);

    expect(updated[0].id).toBe(original[0].id);
    expect(updated[0]).not.toBe(original[0]);
    expect(updated[0].metadata?.custom).toMatchObject({
      usageAccounting: {
        version: 1,
        epoch: 0,
        sinceCompaction: { input: 200, output: 40, cacheRead: 1_800, cacheWrite: 0 },
      },
    });
  });

  it("does not remount an earlier group when a model boundary and reply arrive", () => {
    const beforeSwap = convertToThreadMessages([
      {
        role: "assistant",
        content: "First model response.",
        messageId: "before-swap",
        transcriptSeqs: [7_020],
      },
    ]);
    const afterSwap = convertToThreadMessages([
      {
        role: "assistant",
        content: "First model response.",
        messageId: "before-swap",
        transcriptSeqs: [7_020],
      },
      {
        role: "system",
        content: "Switched model",
        modelChange: { provider: "anthropic", modelId: "claude-opus" },
        messageId: "model-swap",
        transcriptSeqs: [7_021],
      },
      {
        role: "assistant",
        content: "Second model response.",
        messageId: "after-swap",
        transcriptSeqs: [7_022],
      },
    ]);

    // The first row receives the divider metadata, so its value updates, but
    // its assistant-ui key stays fixed and the later reply keeps its own key.
    // React therefore updates one row without remounting anything below it.
    expect(afterSwap[0].id).toBe(beforeSwap[0].id);
    expect(afterSwap[0]).not.toBe(beforeSwap[0]);
    expect(afterSwap.map((message) => message.role)).toEqual(["assistant", "assistant"]);
    expect(afterSwap.map((message) => message.id)).toEqual(["msg-seq-7020", "msg-seq-7022"]);
    expect(afterSwap[0].metadata?.custom?.timelineAfter).toMatchObject([
      {
        id: "msg-seq-7021",
        custom: { modelChange: { provider: "anthropic", modelId: "claude-opus" } },
      },
    ]);
  });
});

describe("message-converter assistant footer metadata", () => {
  it("retains provider and normalises provider cache fields from paged history", () => {
    const mapped = mapRawChatMessages([
      {
        role: "assistant",
        content: "Cached answer.",
        provider: "anthropic",
        model: "claude-opus-4-8",
        usage: {
          input: 200,
          output: 80,
          cache_read_input_tokens: 1_800,
          cache_creation_input_tokens: 400,
        },
        __playerOne: {
          seq: 7_030,
          usageLedger: {
            version: 1,
            epoch: 2,
            sinceCompaction: {
              input: 500,
              output: 180,
              cacheRead: 12_000,
              cacheWrite: 900,
            },
          },
        },
      },
    ]);

    expect(mapped[0]).toMatchObject({
      provider: "anthropic",
      model: "claude-opus-4-8",
      usage: { input: 200, output: 80, cacheRead: 1_800, cacheWrite: 400 },
      usageAccounting: {
        version: 1,
        epoch: 2,
        sinceCompaction: { input: 500, output: 180, cacheRead: 12_000, cacheWrite: 900 },
      },
    });
  });

  it("keeps OpenAI cache buckets exclusive for paged and seeded history", () => {
    const message = {
      role: "assistant",
      content: "Cached OpenAI answer.",
      usage: {
        input_tokens: 10_000,
        output_tokens: 250,
        input_tokens_details: { cached_tokens: 8_000, cache_write_tokens: 500 },
      },
      __playerOne: { seq: 7_031 },
    };

    expect(mapRawChatMessages([message])[0].usage).toEqual({
      input: 1_500,
      output: 250,
      cacheRead: 8_000,
      cacheWrite: 500,
    });
    expect(extractSeedMeta(message).usage).toEqual({
      input: 1_500,
      output: 250,
      cacheRead: 8_000,
      cacheWrite: 500,
    });
  });

  // A coding harness's turn writes several reply rows; the last carries what the whole turn spent and how many model
  // calls that was, and the others carry zero usage with no calls (`sessions/harness-turn-usage.ts`).
  it("reads the call count a harness turn's row says, and ignores one that is not a count", () => {
    const row = (calls: unknown) => ({
      role: "assistant",
      content: "x",
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, calls },
      __playerOne: { seq: 1 },
    });
    expect(mapRawChatMessages([row(0)])[0].usage?.calls).toBe(0);
    expect(mapRawChatMessages([row(4)])[0].usage?.calls).toBe(4);
    expect(mapRawChatMessages([row(-1)])[0].usage).not.toHaveProperty("calls");
    expect(mapRawChatMessages([row("4")])[0].usage).not.toHaveProperty("calls");
    expect(mapRawChatMessages([row(undefined)])[0].usage).not.toHaveProperty("calls");
  });

  it("reads a harness turn's usage from its own field, and the row's usage when that field is not usage", () => {
    const none = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0 };
    const turn = { calls: 4, input: 6_000, output: 900, cacheRead: 40_000, cacheWrite: 0, costUsd: 0.1 };
    const row = { role: "assistant", content: "Done.", usage: none, harnessTurnUsage: turn, __playerOne: { seq: 1 } };
    const shown = { input: 6_000, output: 900, cacheRead: 40_000, cacheWrite: 0, calls: 4 };

    expect(mapRawChatMessages([row])[0].usage).toEqual(shown);
    expect(extractSeedMeta(row).usage).toEqual(shown);
    expect(mapRawChatMessages([{ ...row, harnessTurnUsage: "lots" }])[0].usage).toEqual(none);
    expect(extractSeedMeta({ ...row, harnessTurnUsage: [turn] }).usage).toEqual(none);
  });

  it("counts a harness reply's model calls from its last row and shows no last prompt of its own", () => {
    const none = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0 };
    const out = convertToThreadMessages([
      { role: "assistant", content: "Looking.", messageId: "h-1", transcriptSeqs: [30], usage: none },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "t1", name: "harness_execute", arguments: {} }],
        messageId: "h-2",
        transcriptSeqs: [31],
        usage: none,
      },
      {
        role: "toolResult",
        content: [{ type: "text", text: "ok" }],
        toolCallId: "t1",
        toolName: "harness_execute",
        messageId: "h-tool",
        transcriptSeqs: [32],
      },
      {
        role: "assistant",
        content: "Done.",
        messageId: "h-3",
        transcriptSeqs: [33],
        usage: { input: 6_000, output: 900, cacheRead: 40_000, cacheWrite: 0, calls: 4 },
      },
    ]);

    expect(out).toHaveLength(1);
    // Four calls, not the three rows' worth; and the summed prompt is not offered as the last one.
    expect(out[0].metadata?.custom?.usage).toEqual({
      input: 6_000,
      output: 900,
      cacheRead: 40_000,
      cacheWrite: 0,
      calls: 4,
    });
  });

  it("carries the versioned usage ledger through seeded history", () => {
    expect(
      extractSeedMeta({
        role: "assistant",
        content: "Seeded answer.",
        __playerOne: {
          seq: 7_031,
          usageLedger: {
            version: 1,
            epoch: 3,
            sinceCompaction: { input: 7, output: 8, cacheRead: 9, cacheWrite: 10 },
          },
        },
      }),
    ).toMatchObject({
      usageAccounting: {
        version: 1,
        epoch: 3,
        sinceCompaction: { input: 7, output: 8, cacheRead: 9, cacheWrite: 10 },
      },
    });
  });

  it("ignores malformed or unsupported usage ledgers", () => {
    const mapped = mapRawChatMessages([
      {
        role: "assistant",
        content: "Legacy answer.",
        usage: { input: 100, output: 20 },
        __playerOne: {
          seq: 7_032,
          usageLedger: {
            version: 2,
            epoch: 0,
            sinceCompaction: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 },
          },
        },
      },
    ]);

    expect(mapped[0].usage).toEqual({ input: 100, output: 20 });
    expect(mapped[0].usageAccounting).toBeUndefined();
  });

  it("aggregates usage across model calls folded into one assistant reply", () => {
    const converted = convertToThreadMessages([
      {
        role: "assistant",
        content: "First call.",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        usage: { input: 1_000, output: 100, cacheRead: 2_000 },
        usageAccounting: {
          version: 1,
          epoch: 0,
          sinceCompaction: { input: 1_000, output: 100, cacheRead: 2_000, cacheWrite: 0 },
        },
        messageId: "call-one",
        transcriptSeqs: [7_031],
      },
      {
        role: "assistant",
        content: "Second call.",
        provider: "openrouter",
        model: "anthropic/claude-opus-4.8",
        usage: { input: 200, output: 300, cacheRead: 4_000, cacheWrite: 500 },
        usageAccounting: {
          version: 1,
          epoch: 0,
          sinceCompaction: { input: 1_200, output: 400, cacheRead: 6_000, cacheWrite: 500 },
        },
        messageId: "call-two",
        transcriptSeqs: [7_032],
      },
    ]);

    expect(converted).toHaveLength(1);
    expect(converted[0].metadata?.custom).toMatchObject({
      provider: "openrouter",
      model: "anthropic/claude-opus-4.8",
      usage: { input: 1_200, output: 400, cacheRead: 6_000, cacheWrite: 500 },
      usageAccounting: {
        version: 1,
        epoch: 0,
        sinceCompaction: { input: 1_200, output: 400, cacheRead: 6_000, cacheWrite: 500 },
      },
    });
  });
});

describe("message-converter compaction handling", () => {
  it("keeps the post-compaction accounting epoch separate", () => {
    const out = convertToThreadMessages([
      {
        role: "assistant",
        content: "Before.",
        messageId: "before-compaction",
        transcriptSeqs: [1],
        usage: { input: 100, output: 20 },
        usageAccounting: {
          version: 1,
          epoch: 0,
          sinceCompaction: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 },
        },
      },
      {
        role: "system",
        content: "Compaction",
        compaction: { id: "comp-epoch" },
        messageId: "comp-epoch",
        transcriptSeqs: [2],
      },
      {
        role: "assistant",
        content: "After.",
        messageId: "after-compaction",
        transcriptSeqs: [3],
        usage: { input: 5, output: 2, cacheRead: 10 },
        usageAccounting: {
          version: 1,
          epoch: 1,
          sinceCompaction: { input: 5, output: 2, cacheRead: 10, cacheWrite: 0 },
        },
      },
    ]);

    expect(out).toHaveLength(2);
    expect(out[1].metadata?.custom).toMatchObject({
      usageAccounting: {
        version: 1,
        epoch: 1,
        sinceCompaction: { input: 5, output: 2, cacheRead: 10, cacheWrite: 0 },
      },
    });
  });

  it("folds a compaction divider onto the preceding stable row", () => {
    const msgs: RawChatMessage[] = [
      { role: "user", content: "hello", messageId: "u1", transcriptSeqs: [1] },
      {
        role: "system",
        content: "Compaction",
        compaction: { id: "comp-abc" },
        messageId: "comp-abc",
        transcriptSeqs: [2],
      },
      { role: "assistant", content: "after compaction", messageId: "a1", transcriptSeqs: [3] },
    ];

    const out = convertToThreadMessages(msgs);

    expect(out.map((message) => message.role)).toEqual(["user", "assistant"]);
    const timeline = out[0].metadata?.custom?.timelineAfter as UiSystemTimelineEntry[] | undefined;
    expect(timeline).toHaveLength(1);
    expect(timeline?.[0]).toMatchObject({
      id: "msg-seq-2",
      custom: { compaction: { id: "comp-abc" } },
    });
    // The divider renders its own UI; the text content is intentionally empty.
    expect(timeline?.[0].content).toBe("");
    // It must not collapse the surrounding user/assistant turns.
    expect(out.some((m) => m.role === "user")).toBe(true);
    expect(out.some((m) => m.role === "assistant")).toBe(true);
    expect(convertToThreadMessages(msgs)).toBe(out);
  });

  it("still renders a plain (non-compaction) system message as text", () => {
    const out = convertToThreadMessages([
      { role: "system", content: "plain notice", messageId: "s9", transcriptSeqs: [99] },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].role).toBe("system");
    expect(out[0].content).toBe("plain notice");
    const custom = out[0].metadata?.custom as { compaction?: unknown } | undefined;
    expect(custom?.compaction).toBeUndefined();
  });

  it("gives two compaction markers distinct identities", () => {
    const out = convertToThreadMessages([
      {
        role: "system",
        content: "Compaction",
        compaction: { id: "c1" },
        messageId: "c1",
        transcriptSeqs: [4],
      },
      { role: "assistant", content: "mid", messageId: "am", transcriptSeqs: [5] },
      {
        role: "system",
        content: "Compaction",
        compaction: { id: "c2" },
        messageId: "c2",
        transcriptSeqs: [6],
      },
    ]);
    const leading = out[0].metadata?.custom as { compaction?: { id?: string } } | undefined;
    const trailing = out[1].metadata?.custom?.timelineAfter as UiSystemTimelineEntry[] | undefined;
    expect(leading?.compaction?.id).toBe("c1");
    expect(trailing?.[0]).toMatchObject({
      id: "msg-seq-6",
      custom: { compaction: { id: "c2" } },
    });
  });
});

describe("message-converter team-chat identity", () => {
  it("keeps the same UI id when a live preview becomes a durable transcript row", () => {
    const teamChat = {
      threadId: "thread-live",
      fromAgentId: "main",
      fromSessionKey: "agent:main:main",
      toAgentId: "researcher",
      toSessionKey: "agent:researcher:main",
      deliveryMode: "wake" as const,
      direction: "outgoing" as const,
      replyId: "reply-live",
      replyTo: ["reply-parent-a", "reply-parent-b"],
      runId: "target-run",
    };
    const preview = convertToThreadMessages([
      {
        role: "user",
        content: "Please investigate",
        messageId: "live-team-chat:call-1:0",
        teamChat,
      },
    ]);
    const durable = convertToThreadMessages([
      {
        role: "user",
        content: "Please investigate",
        messageId: "stored-message",
        transcriptSeqs: [8],
        teamChat,
      },
    ]);

    expect(preview[0]?.id).toBe(durable[0]?.id);
    expect(preview[0]?.metadata?.custom?.teamChat).toMatchObject({
      replyId: "reply-live",
      replyTo: ["reply-parent-a", "reply-parent-b"],
    });
  });

  it("never emits duplicate ids when a preview and its durable row coexist", () => {
    // Reconciliation should retire the preview before render, but a race (or a
    // text drift between the tool descriptor and the persisted row) can leave
    // both in one array. assistant-ui hard-crashes on duplicate ids
    // (MessageRepository performOp/link), so the converter must disambiguate.
    const teamChat = {
      threadId: "thread-dup",
      fromAgentId: "alice",
      fromSessionKey: "agent:alice:aa:x",
      toAgentId: "bob",
      toSessionKey: "agent:bob:subagent:y",
      deliveryMode: "wake" as const,
      direction: "outgoing" as const,
      runId: "run-dup",
    };
    const out = convertToThreadMessages([
      { role: "user", content: "descriptor text", messageId: "live-team-chat:call-9:0", teamChat },
      {
        role: "user",
        content: "persisted text (drifted)",
        messageId: "stored-dup",
        transcriptSeqs: [11],
        teamChat,
      },
    ]);

    expect(out).toHaveLength(2);
    const ids = out.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    // The repeat is disambiguated by ROW IDENTITY (not position), and each id
    // must carry its own row's content -- a slot swap serving the other row's
    // text would pass a bare uniqueness check.
    expect(ids[1]).toContain("stored-dup");
    expect(JSON.stringify(out[0].content)).toContain("descriptor text");
    expect(JSON.stringify(out[1].content)).toContain("persisted text (drifted)");

    // Determinism + cache identity: an identical next render (e.g. a streaming
    // chunk elsewhere in the thread) must reuse the exact same ids and object
    // references, or assistant-ui remounts the duplicate card on every chunk.
    const again = convertToThreadMessages([
      { role: "user", content: "descriptor text", messageId: "live-team-chat:call-9:0", teamChat },
      {
        role: "user",
        content: "persisted text (drifted)",
        messageId: "stored-dup",
        transcriptSeqs: [11],
        teamChat,
      },
    ]);
    expect(again).toBe(out);
  });

  it("never emits duplicate ids for two durable rows sharing one exchange tuple", () => {
    // The runtime mints teamChat.runId per exchange, so durable rows should
    // never share the whole tuple in practice -- this pins the converter's
    // defensive guard for malformed or future wire shapes.
    const teamChat = {
      threadId: "thread-two-sends",
      fromAgentId: "main",
      fromSessionKey: "agent:main:main",
      toAgentId: "researcher",
      toSessionKey: "agent:researcher:main",
      deliveryMode: "wake" as const,
      direction: "outgoing" as const,
      runId: "run-two-sends",
    };
    const out = convertToThreadMessages([
      { role: "user", content: "first send", messageId: "row-1", transcriptSeqs: [21], teamChat },
      { role: "assistant", content: "between", messageId: "row-2", transcriptSeqs: [22] },
      { role: "user", content: "second send", messageId: "row-3", transcriptSeqs: [23], teamChat },
    ]);

    expect(out).toHaveLength(3);
    const ids = out.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("serves a row its own content after a same-tuple sibling leaves the window", () => {
    // Regression: with a positional dup suffix and an identity-free
    // fingerprint, rendering [P1, P2] and then [P2] alone (window slide) let
    // P2 take over P1's base id AND hit P1's cache entry when the texts had
    // equal length -- P1's text rendered under P2's card. The fingerprint now
    // carries the row's messageId, so the takeover reconverts.
    const teamChat = {
      threadId: "thread-slide",
      fromAgentId: "alice",
      fromSessionKey: "agent:alice:main",
      toAgentId: "bob",
      toSessionKey: "agent:bob:main",
      deliveryMode: "wake" as const,
      direction: "outgoing" as const,
      runId: "run-slide",
    };
    // Equal-length texts: the old content signature (length only) collided.
    const p1: RawChatMessage = {
      role: "user",
      content: "restart svc A",
      messageId: "live-team-chat:call-a:0",
      teamChat,
    };
    const p2: RawChatMessage = {
      role: "user",
      content: "restart svc B",
      messageId: "live-team-chat:call-b:0",
      teamChat,
    };

    const both = convertToThreadMessages([p1, p2]);
    expect(JSON.stringify(both[1].content)).toContain("restart svc B");

    const slid = convertToThreadMessages([p2]);
    expect(slid).toHaveLength(1);
    expect(JSON.stringify(slid[0].content)).toContain("restart svc B");
  });
});

describe("message-converter system entries", () => {
  it("keeps the latest running compaction lifecycle entry", () => {
    const out = convertToThreadMessages([
      { role: "user", content: "Start", messageId: "u-compact", transcriptSeqs: [60] },
      {
        role: "user",
        content: "[system] Conversation compaction is in progress.",
        messageId: "compact-running",
        transcriptSeqs: [61],
        system: {
          type: "compaction",
          severity: "info",
          data: {
            source: "compaction",
            event: "status",
            state: "running",
            operationId: "operation-2",
          },
        },
      },
    ]);

    expect(out).toHaveLength(1);
    expect(out[0].metadata?.custom?.timelineAfter).toMatchObject([
      {
        // Keyed by the episode's operation id, so the card the live record draws and its entries are one node.
        id: "msg-compaction-operation-2",
        custom: {
          system: {
            type: "compaction",
            data: { state: "running" },
          },
        },
      },
    ]);
  });

  it("advances the episode's own row to completed instead of retiring it", () => {
    const out = convertToThreadMessages([
      { role: "user", content: "Start", messageId: "u-before", transcriptSeqs: [62] },
      {
        role: "user",
        content: "[system] Conversation compaction is in progress.",
        messageId: "compact-running-2",
        transcriptSeqs: [63],
        system: {
          type: "compaction",
          severity: "info",
          data: {
            source: "compaction",
            event: "status",
            state: "running",
            operationId: "operation-2",
          },
        },
      },
      {
        role: "system",
        content: "Compaction",
        compaction: { id: "native-compaction" },
        messageId: "native-compaction",
        transcriptSeqs: [64],
      },
      {
        role: "user",
        content: "[system] Conversation compaction completed.",
        messageId: "compact-completed",
        transcriptSeqs: [65],
        system: {
          type: "compaction",
          severity: "info",
          data: {
            source: "compaction",
            event: "status",
            state: "completed",
            operationId: "operation-2",
            reportStatus: "persisted",
            reportIndexed: true,
            details: {
              reductiveness: {
                sourcePrefixTokens: 12_343,
                replacementTokens: 1_046,
                minimumSavingsTokens: 1_000,
                savingsTokens: 11_297,
              },
            },
          },
        },
      },
      { role: "assistant", content: "Done", messageId: "a-after", transcriptSeqs: [66] },
    ]);

    expect(out.map((message) => message.role)).toEqual(["user", "assistant"]);
    const timeline = out[0].metadata?.custom?.timelineAfter as UiSystemTimelineEntry[] | undefined;
    // ONE row: the episode, anchored on its first edge, carrying the outcome
    // and the native compaction boundary it produced. Before the 2026-09-16
    // episode work the terminal entry retired the row entirely, so the operator
    // watched a pill vanish and never learnt what came of the compaction; the
    // row now stays and changes phase, which is also what keeps the rendered
    // component from remounting. The boundary marker folds onto it (planning
    // 2.14): the episode's result state IS the divider, so a second row would
    // draw a second result.
    expect(timeline).toHaveLength(1);
    const episodeRow = timeline?.find((entry) => entry.custom?.compactionEpisode);
    expect(episodeRow?.custom?.compactionEpisode).toMatchObject({
      operationId: "operation-2",
      state: "completed",
      phase: "completed",
      compactionEntryId: "native-compaction",
      completion: {
        operationId: "operation-2",
        reduction: {
          sourcePrefixTokens: 12_343,
          replacementTokens: 1_046,
          savingsTokens: 11_297,
        },
        reportStatus: "persisted",
        reportIndexed: true,
      },
    });
    expect(timeline?.find((entry) => entry.custom?.compaction)).toBeUndefined();
  });

  it("refreshes a cached divider when completed diagnostics arrive", () => {
    const initial = convertToThreadMessages([
      { role: "user", content: "Start", messageId: "u-cache", transcriptSeqs: [67] },
      {
        role: "system",
        content: "Compaction",
        compaction: { id: "native-cache-compaction" },
        messageId: "native-cache-compaction",
        transcriptSeqs: [68],
      },
    ]);
    const completed = convertToThreadMessages([
      { role: "user", content: "Start", messageId: "u-cache", transcriptSeqs: [67] },
      {
        role: "system",
        content: "Compaction",
        compaction: { id: "native-cache-compaction" },
        messageId: "native-cache-compaction",
        transcriptSeqs: [68],
      },
      {
        role: "user",
        content: "[system] Conversation compaction completed.",
        messageId: "compact-cache-completed",
        transcriptSeqs: [69],
        system: {
          type: "compaction",
          severity: "info",
          data: {
            source: "compaction",
            event: "status",
            state: "completed",
            operationId: "operation-cache",
            details: {
              reductiveness: {
                sourcePrefixTokens: 8_000,
                replacementTokens: 2_000,
                savingsTokens: 6_000,
              },
            },
          },
        },
      },
    ]);

    expect(completed).not.toBe(initial);
    const timeline = completed[0].metadata?.custom?.timelineAfter as
      | UiSystemTimelineEntry[]
      | undefined;
    // The completed edge arrived with no running edge before it, so the
    // boundary was paired with it by the unassigned-divider rule; the episode
    // that edge anchors claims the boundary and carries the diagnostics.
    expect(timeline).toHaveLength(1);
    expect(timeline?.[0].custom?.compaction).toBeUndefined();
    expect(timeline?.[0].custom?.compactionEpisode).toMatchObject({
      operationId: "operation-cache",
      state: "completed",
      compactionEntryId: "native-cache-compaction",
      completion: {
        operationId: "operation-cache",
        reduction: { savingsTokens: 6_000 },
      },
    });
  });

  it("joins overlapping completed operations to their own dividers", () => {
    const out = convertToThreadMessages([
      { role: "user", content: "Start", messageId: "u-overlap", transcriptSeqs: [80] },
      {
        role: "user",
        content: "[system] Compaction A is running.",
        transcriptSeqs: [81],
        system: {
          type: "compaction",
          severity: "info",
          data: {
            source: "compaction",
            event: "status",
            state: "running",
            operationId: "operation-a",
          },
        },
      },
      {
        role: "system",
        content: "Compaction",
        compaction: { id: "divider-a" },
        transcriptSeqs: [82],
      },
      {
        role: "user",
        content: "[system] Compaction B is running.",
        transcriptSeqs: [83],
        system: {
          type: "compaction",
          severity: "info",
          data: {
            source: "compaction",
            event: "status",
            state: "running",
            operationId: "operation-b",
          },
        },
      },
      {
        role: "system",
        content: "Compaction",
        compaction: { id: "divider-b" },
        transcriptSeqs: [84],
      },
      {
        role: "user",
        content: "[system] Compaction A completed.",
        transcriptSeqs: [85],
        system: {
          type: "compaction",
          severity: "info",
          data: {
            source: "compaction",
            event: "status",
            state: "completed",
            operationId: "operation-a",
            details: {
              reductiveness: {
                sourcePrefixTokens: 8_000,
                replacementTokens: 2_000,
                savingsTokens: 6_000,
              },
            },
          },
        },
      },
      {
        role: "user",
        content: "[system] Compaction B completed.",
        transcriptSeqs: [86],
        system: {
          type: "compaction",
          severity: "info",
          data: {
            source: "compaction",
            event: "status",
            state: "completed",
            operationId: "operation-b",
            details: {
              reductiveness: {
                sourcePrefixTokens: 9_000,
                replacementTokens: 2_000,
                savingsTokens: 7_000,
              },
            },
          },
        },
      },
      { role: "assistant", content: "Done", messageId: "a-overlap", transcriptSeqs: [87] },
    ]);

    const timeline = out[0].metadata?.custom?.timelineAfter as
      | UiSystemTimelineEntry[]
      | undefined;
    // Each operation's boundary folds onto ITS OWN episode: the point of this
    // case is that two overlapping operations join to the right divider, and
    // since 2026-09-16 (planning 2.14) the divider travels on the episode row
    // rather than standing beside it.
    expect(
      timeline
        ?.map((entry) => entry.custom?.compactionEpisode as CompactionEpisode | undefined)
        .filter((episode) => episode !== undefined)
        .map((episode) => ({
          operationId: episode?.operationId,
          compactionEntryId: episode?.compactionEntryId,
          completion: episode?.completion,
        })),
    ).toEqual([
      {
        operationId: "operation-a",
        compactionEntryId: "divider-a",
        completion: {
          operationId: "operation-a",
          reduction: {
            sourcePrefixTokens: 8_000,
            replacementTokens: 2_000,
            savingsTokens: 6_000,
          },
        },
      },
      {
        operationId: "operation-b",
        compactionEntryId: "divider-b",
        completion: {
          operationId: "operation-b",
          reduction: {
            sourcePrefixTokens: 9_000,
            replacementTokens: 2_000,
            savingsTokens: 7_000,
          },
        },
      },
    ]);
    expect(timeline?.some((entry) => entry.custom?.compaction)).toBe(false);
  });

  it("folds a visible system card without shifting the following message id", () => {
    const out = convertToThreadMessages([
      { role: "user", content: "Start", messageId: "u-card", transcriptSeqs: [70] },
      {
        role: "user",
        content: "[system] Gateway restarted.",
        messageId: "system-card",
        transcriptSeqs: [71],
        system: { type: "gateway-restarted", severity: "info" },
      },
      { role: "assistant", content: "Back online", messageId: "a-card", transcriptSeqs: [72] },
    ]);

    expect(out.map((message) => message.id)).toEqual(["msg-seq-70", "msg-seq-72"]);
    expect(out[0].metadata?.custom?.timelineAfter).toMatchObject([
      {
        id: "msg-seq-71",
        content: "Gateway restarted.",
        custom: { system: { type: "gateway-restarted", severity: "info" } },
      },
    ]);
  });

  it("keeps a runtime restart card after an empty failed assistant row", () => {
    const out = convertToThreadMessages(
      mapRawChatMessages([
        { role: "user", content: "Start", __playerOne: { id: "u-restart", seq: 73 } },
        { role: "assistant", content: [], __playerOne: { id: "a-failed", seq: 74 } },
        {
          role: "user",
          content: "[system] The runtime restarted while this conversation was mid-response.",
          playerOneSystem: { type: "gateway-restart", severity: "warn" },
          __playerOne: { id: "gateway-restart", seq: 75 },
        },
        { role: "assistant", content: "Resumed", __playerOne: { id: "a-resumed", seq: 76 } },
      ]),
    );

    expect(out.map((message) => message.id)).toEqual(["msg-seq-73", "msg-seq-76"]);
    expect(out[0].metadata?.custom?.timelineAfter).toMatchObject([
      {
        id: "msg-seq-75",
        content: "The runtime restarted while this conversation was mid-response.",
        custom: { system: { type: "gateway-restart", severity: "warn" } },
      },
    ]);
  });

  it.each([
    {
      source: "raw playerOneSystem field",
      message: {
        role: "user",
        content: "[system] This agent is stopped by the low-disk safeguard.",
        playerOneSystem: {
          type: "disk-safeguard",
          severity: "warn",
          forwardToModel: true,
          rollupKey: "disk-safeguard:episode-42",
          data: { episodeId: "episode-42" },
        },
        __playerOne: { seq: 72 },
      },
    },
    {
      source: "surfaced __playerOne.system envelope",
      message: {
        role: "user",
        content: "[system] This agent is stopped by the low-disk safeguard.",
        __playerOne: {
          seq: 73,
          kind: "system",
          system: {
            type: "disk-safeguard",
            severity: "warn",
            forwardToModel: true,
            rollupKey: "disk-safeguard:episode-42",
            data: { episodeId: "episode-42" },
          },
        },
      },
    },
  ])("converts disk-safeguard metadata from the $source", ({ message }) => {
    const mapped = mapRawChatMessages([message]);
    expect(mapped).toHaveLength(1);
    expect(mapped[0].system).toEqual({
      type: "disk-safeguard",
      severity: "warn",
      forwardToModel: true,
      rollupKey: "disk-safeguard:episode-42",
      data: { episodeId: "episode-42" },
    });

    const converted = convertToThreadMessages(mapped);
    expect(converted).toHaveLength(1);
    expect(converted[0].role).toBe("system");
    expect(converted[0].content).toBe("This agent is stopped by the low-disk safeguard.");
    expect(converted[0].metadata?.custom?.system).toEqual(mapped[0].system);
  });

  it("routes a system-notice to the system slot from the raw playerOneSystem field (no __playerOne.kind)", () => {
    // The paged history reader (chat.history.page) and the live broadcasters
    // attach only {id,seq} and never lift kind:"system" -- but they preserve the
    // raw playerOneSystem field. The UI must still route the notice to the system
    // slot from that typed field, not render it as a user bubble.
    const raw = [
      {
        role: "user",
        content: "[system] Voice call started: replies on this session are now spoken aloud.",
        playerOneSystem: {
          type: "system-notice",
          severity: "info",
          forwardToModel: true,
          rollupKey: "voice:call-started",
          data: { source: "voice", event: "call-started" },
        },
        __playerOne: { seq: 7 },
      },
    ];
    const mapped = mapRawChatMessages(raw);
    expect(mapped[0].system?.type).toBe("system-notice");
    expect(mapped[0].system?.severity).toBe("info");

    const out = convertToThreadMessages(mapped);
    expect(out).toHaveLength(1);
    expect(out[0].role).toBe("system");
    // The [system] prefix is stripped for display; the model still reads it.
    expect(out[0].content).toBe(
      "Voice call started: replies on this session are now spoken aloud.",
    );
    const custom = out[0].metadata?.custom as { system?: { type?: string } } | undefined;
    expect(custom?.system?.type).toBe("system-notice");
  });

  it("routes an older build's system entry, stored under openclawSystem, to the system slot", () => {
    const raw = [
      {
        role: "user",
        content: "[system] Voice call started: replies on this session are now spoken aloud.",
        openclawSystem: { type: "system-notice", severity: "info", rollupKey: "voice:call-started" },
        __playerOne: { seq: 7 },
      },
    ];
    const mapped = mapRawChatMessages(raw);
    expect(mapped[0].system?.type).toBe("system-notice");
    const out = convertToThreadMessages(mapped);
    expect(out).toHaveLength(1);
    expect(out[0].role).toBe("system");
  });

  it("skips an older build's persisted abort partial, marked openclawAbort, as it skips a current one", () => {
    const mapped = mapRawChatMessages([
      { role: "user", content: "write me a poem", __playerOne: { seq: 1 } },
      {
        role: "assistant",
        content: [{ type: "text", text: "Roses are" }],
        openclawAbort: { aborted: true },
        __playerOne: { seq: 2 },
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Roses are" }],
        playerOneAbort: { aborted: true },
        __playerOne: { seq: 3 },
      },
    ]);
    expect(mapped).toHaveLength(1);
    expect(mapped[0].role).toBe("user");
  });

  it("routes a large audio transcript hand-off to the system slot instead of a user bubble", () => {
    const out = convertToThreadMessages(
      mapRawChatMessages([
        {
          role: "user",
          content:
            "[system] The operator's audio transcript is ready for agent processing.",
          playerOneSystem: {
            type: "audio-transcript-ready",
            severity: "info",
            data: {
              source: "audio-transcript",
              path: "attachments/transcripts/audio-transcript-example.txt",
              bytes: 142_271,
              audioCount: 1,
            },
          },
          __playerOne: { seq: 8 },
        },
      ]),
    );

    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      role: "system",
      content: "The operator's audio transcript is ready for agent processing.",
      metadata: {
        custom: {
          system: {
            type: "audio-transcript-ready",
            severity: "info",
            data: {
              path: "attachments/transcripts/audio-transcript-example.txt",
              bytes: 142_271,
            },
          },
        },
      },
    });
  });

  it("routes via the surfaced __playerOne.kind:'system' envelope when present", () => {
    const raw = [
      {
        role: "user",
        content: "[system] Surface attached: site-assist panel.",
        __playerOne: { seq: 9, kind: "system", system: { type: "system-notice", severity: "info" } },
      },
    ];
    const out = convertToThreadMessages(mapRawChatMessages(raw));
    expect(out[0].role).toBe("system");
    expect(out[0].content).toBe("Surface attached: site-assist panel.");
  });

  it("leaves an ordinary user message untouched (no playerOneSystem)", () => {
    const out = convertToThreadMessages(
      mapRawChatMessages([
        { role: "user", content: "just a normal message", __playerOne: { seq: 3 } },
      ]),
    );
    expect(out[0].role).toBe("user");
  });
});

describe("message-converter typed team chat", () => {
  const incoming = {
    threadId: "thread-1",
    fromAgentId: "researcher",
    fromSessionKey: "agent:researcher:subagent:a2a-thread-1",
    toAgentId: "main",
    toSessionKey: "agent:main:main",
    deliveryMode: "wake" as const,
    direction: "incoming" as const,
    runId: "run-1",
  };

  it("carries first-class metadata on user records before legacy provenance", () => {
    const mapped = mapRawChatMessages([
      {
        role: "user",
        content: "Exact answer",
        teamChat: incoming,
        provenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:legacy:main",
        },
        __playerOne: { seq: 40 },
      },
    ]);
    expect(mapped[0].teamChat).toEqual(incoming);

    const converted = convertToThreadMessages(mapped);
    expect(converted[0].role).toBe("user");
    expect(converted[0].metadata?.custom).toMatchObject({
      teamChat: incoming,
      interSession: { sourceSessionKey: "agent:legacy:main" },
    });
  });

  it("carries the remote author through the record mirror", () => {
    // The runtime converts the A2A envelope into this block once, at the
    // ingress; the converter's whole job here is to carry it unchanged so no
    // component has to know a protocol shape exists.
    const remoteAuthor = {
      kind: "human" as const,
      displayName: "Robin",
      peerId: "peer_1",
      avatarRef: "/__avatars__/a2a-robin",
    };
    const mapped = mapRawChatMessages([
      {
        role: "user",
        content: "Morning",
        teamChat: { ...incoming, remoteAuthor },
        __playerOne: { seq: 42 },
      },
    ]);
    expect(mapped[0].teamChat?.remoteAuthor).toEqual(remoteAuthor);
    const converted = convertToThreadMessages(mapped);
    expect(converted[0].metadata?.custom).toMatchObject({ teamChat: { remoteAuthor } });
  });

  it("drops half an attribution rather than carrying a name with no peer behind it", () => {
    // A block missing its peer cannot be namespaced to the connection that
    // vouched for it, so it is no attribution at all. The record survives; the
    // author does not, and the card then shows its honest remote-agent
    // attribution instead of a name nothing stands behind.
    const mapped = mapRawChatMessages([
      {
        role: "user",
        content: "Morning",
        teamChat: { ...incoming, remoteAuthor: { kind: "human", displayName: "Robin" } },
        __playerOne: { seq: 43 },
      },
    ]);
    expect(mapped[0].teamChat).toBeTruthy();
    expect(mapped[0].teamChat?.remoteAuthor).toBeUndefined();
  });

  it("keeps a peer's words out of the operator's own bubble", () => {
    // `remote_peer` is a fourth provenance kind, not a reuse of
    // `inter_session`: that one means another LOCAL agent sent this. What the
    // UI needs from it is absolute -- a user-role row the local human did not
    // type must never render as theirs -- so the lift happens whether or not a
    // thread record travelled with it.
    const mapped = mapRawChatMessages([
      {
        role: "user",
        content: "Morning from the other instance",
        provenance: {
          kind: "remote_peer",
          sourceChannel: "a2a",
          sourceTool: "a2a-adapter",
          remoteAuthor: { kind: "human", displayName: "Robin", peerId: "peer_1" },
        },
        __playerOne: { seq: 44 },
      },
    ]);
    expect(mapped[0].remotePeer?.author).toMatchObject({ kind: "human", displayName: "Robin" });
    expect(mapped[0].interSession).toBeUndefined();

    const converted = convertToThreadMessages(mapped);
    expect(converted[0].role).toBe("user");
    expect(converted[0].metadata?.custom).toMatchObject({
      remotePeer: { author: { peerId: "peer_1" } },
    });
  });

  it("keeps the contact a peer's row names, so the chat can draw that contact", () => {
    const mapped = mapRawChatMessages([
      {
        role: "user",
        content: "Morning",
        provenance: {
          kind: "remote_peer",
          sourceChannel: "a2a",
          remoteAuthor: { kind: "human", displayName: "Robin", peerId: "peer_1", contactId: "contact_robin" },
        },
        __playerOne: { seq: 46 },
      },
    ]);
    expect(mapped[0].remotePeer?.author).toEqual({
      kind: "human",
      displayName: "Robin",
      peerId: "peer_1",
      contactId: "contact_robin",
    });
  });

  it("lifts a peer's row even when its authorship will not read", () => {
    const mapped = mapRawChatMessages([
      {
        role: "user",
        content: "Morning",
        provenance: { kind: "remote_peer", remoteAuthor: { kind: "human", displayName: "Robin" } },
        __playerOne: { seq: 45 },
      },
    ]);
    // The row is still marked remote, which is what keeps it off the right-hand
    // side; only the name is missing, and the card says so honestly.
    expect(mapped[0].remotePeer).toBeTruthy();
    expect(mapped[0].remotePeer?.author).toBeUndefined();
  });

  it("carries outgoing metadata on assistant replies", () => {
    const outgoing = {
      ...incoming,
      fromAgentId: "main",
      fromSessionKey: "agent:main:main",
      toAgentId: "researcher",
      toSessionKey: "agent:researcher:subagent:a2a-thread-1",
      direction: "outgoing" as const,
      chain: { id: "chain-1", hop: 14 },
    };
    const converted = convertToThreadMessages(
      mapRawChatMessages([
        {
          role: "assistant",
          content: [{ type: "text", text: "I sent this" }],
          teamChat: outgoing,
          __playerOne: { seq: 41 },
        },
      ]),
    );
    expect(converted[0].role).toBe("assistant");
    expect(converted[0].metadata?.custom).toMatchObject({ teamChat: outgoing });
  });

  it("parses the CLI model-text marker block into a record and strips it from display", () => {
    // CLI-provider transcripts persist buildTeamChatModelText output verbatim,
    // with no structured teamChat record attached.
    const mapped = mapRawChatMessages([
      {
        role: "user",
        content:
          '[Team chat: you sent this to agent "main"]\n[thread=thread-9 run=run-9 state=paused]\n\nPing from the aa channel',
        __playerOne: { seq: 50 },
      },
      {
        role: "user",
        content:
          '[Team chat: message from agent "researcher", not the operator]\n[thread=thread-9]\n\nPong back',
        __playerOne: { seq: 51 },
      },
    ]);
    expect(mapped[0].content).toBe("Ping from the aa channel");
    expect(mapped[0].teamChat).toMatchObject({
      direction: "outgoing",
      toAgentId: "main",
      threadId: "thread-9",
      runId: "run-9",
    });
    expect(mapped[0].teamChat).not.toHaveProperty("paused");
    expect(mapped[1].content).toBe("Pong back");
    expect(mapped[1].teamChat).toMatchObject({
      direction: "incoming",
      fromAgentId: "researcher",
      threadId: "thread-9",
    });
  });

  it("parses the marker from the first text block of an array-content user turn", () => {
    // CLI/image turns store content as blocks; the marker rides the first
    // text block, so string-only handling would miss it.
    const mapped = mapRawChatMessages([
      {
        role: "user",
        content: [
          {
            type: "text",
            text: '[Team chat: you sent this to agent "main"]\n[thread=t-arr run=r-arr]\n\nBody in a block',
          },
        ],
        __playerOne: { seq: 60 },
      },
    ]);
    const block = (mapped[0].content as { type: string; text: string }[])[0];
    expect(block.text).toBe("Body in a block");
    expect(mapped[0].teamChat).toMatchObject({
      direction: "outgoing",
      toAgentId: "main",
      threadId: "t-arr",
      runId: "r-arr",
    });
  });

  it("normalizes causal-chain metadata and drops retired lifecycle fields", () => {
    const mapped = mapRawChatMessages([
      {
        role: "user",
        content: "Continue the chain",
        teamChat: {
          ...incoming,
          chain: { id: " chain-14 ", hop: 14 },
          paused: true,
          notice: "turn_budget_paused",
        },
        __playerOne: { seq: 53 },
      },
    ]);

    expect(mapped[0].teamChat).toMatchObject({ chain: { id: "chain-14", hop: 14 } });
    expect(mapped[0].teamChat).not.toHaveProperty("paused");
    expect(mapped[0].teamChat).not.toHaveProperty("notice");
  });

  it("prefers an attached record over marker parsing but still strips the block", () => {
    const mapped = mapRawChatMessages([
      {
        role: "user",
        content:
          '[Team chat: message from agent "researcher", not the operator]\n[thread=thread-1 run=run-1]\n\nExact answer',
        teamChat: incoming,
        __playerOne: { seq: 52 },
      },
    ]);
    expect(mapped[0].content).toBe("Exact answer");
    expect(mapped[0].teamChat).toEqual(incoming);
  });
});

describe("message-converter user command display cleaning", () => {
  it("carries reply-to metadata into user-message rendering", () => {
    const raw = {
      role: "user",
      content: "answer",
      __playerOne: {
        id: "user-reply-1",
        seq: 21,
        replyToMessage: true,
      },
    };

    expect(mapRawChatMessages([raw])[0]).toMatchObject({
      content: "answer",
      replyToMessage: true,
    });
    expect(extractSeedMeta(raw).replyToMessage).toBe(true);
    expect(convertToThreadMessages(mapRawChatMessages([raw]))[0].metadata?.custom).toMatchObject({
      replyToMessage: true,
    });
  });

  it("reads the client id from structured metadata without changing clean text", () => {
    const raw = {
      role: "user",
      content: "hello there",
      __playerOne: {
        id: "user-1",
        seq: 22,
        clientMessageId: "send-structured",
      },
    };

    expect(mapRawChatMessages([raw])[0]).toMatchObject({
      content: "hello there",
      clientId: "send-structured",
    });
    expect(extractSeedMeta(raw).clientId).toBe("send-structured");
  });

  // Security review of lane card-rulings, note 4 (2026-10-20): the press stamp the doors write on a card's answer row
  // is what makes the row a receipt in the thread, so the converter carries it, and only from the runtime's metadata.
  it("carries the press stamp of a card's answer row, and nothing a row's words or another role claim", () => {
    const marker = '<!-- ui_response:ui_abcdefghijklmnopqrst {"action":"save","round":1,"revision":1,"values":{}} -->';
    const stamp = { uiId: "ui_abcdefghijklmnopqrst", action: "save", round: 1, revision: 1 };
    const [answer, typed, agent, smuggled] = mapRawChatMessages([
      { role: "user", content: `Card: save\n\n${marker}`, __playerOne: { seq: 30, uiResponse: stamp } },
      { role: "user", content: `Card: save\n\n${marker}`, __playerOne: { seq: 31 } },
      { role: "assistant", content: "Saved.", __playerOne: { seq: 32, uiResponse: stamp } },
      { role: "user", content: "hi", uiResponse: stamp, __playerOne: { seq: 33, uiResponse: { uiId: "x" } } },
    ]);
    expect(answer.uiResponse).toEqual(stamp);
    expect(typed.uiResponse).toBeUndefined();
    expect(agent.uiResponse).toBeUndefined();
    expect(smuggled.uiResponse).toBeUndefined();
    const [thread] = convertToThreadMessages([answer]);
    expect((thread.metadata as { custom?: { uiResponse?: unknown } }).custom?.uiResponse).toEqual(stamp);
  });

  it("prefers structured metadata over a legacy text marker", () => {
    const out = mapRawChatMessages([
      {
        role: "user",
        content: "hello there\n<!-- clientId:send-legacy -->",
        __playerOne: { seq: 22, clientMessageId: "send-structured" },
      },
    ]);

    expect(out[0]).toMatchObject({
      content: "hello there",
      clientId: "send-structured",
    });
  });

  it("strips the [date] envelope and clientId marker from a command turn", () => {
    const out = convertToThreadMessages([
      {
        role: "user",
        content:
          "[Sun 2026-05-24 00:42 GMT+2] /compact\n<!-- clientId:7a0870d5-018c-4140-86e3-1f6d9d10b55c -->",
        messageId: "cmd1",
        transcriptSeqs: [20],
      },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].content).toBe("/compact");
  });

  it("strips the leading injected timestamp from normal prose (no slash command)", () => {
    // Timestamp injection was removed; the leading `[DOW date time tz]` form is
    // stripped from display so historical turns don't show it.
    const out = convertToThreadMessages([
      {
        role: "user",
        content: "[Tue 2026-05-12 21:16 GMT+2] check speed now",
        messageId: "cmd2",
        transcriptSeqs: [21],
      },
    ]);
    expect(out[0].content).toBe("check speed now");
  });

  it("leaves a non-timestamp leading bracket intact (narrow strip)", () => {
    const out = convertToThreadMessages([
      {
        role: "user",
        content: "[note] remember the milk",
        messageId: "cmd2b",
        transcriptSeqs: [23],
      },
    ]);
    expect(out[0].content).toBe("[note] remember the milk");
  });

  it("strips the trailing injected timestamp comment from a normal message", () => {
    const out = convertToThreadMessages([
      {
        role: "user",
        content: "what time is it? <!-- [Wed 2026-03-11 23:51 PDT] -->",
        messageId: "cmd2c",
        transcriptSeqs: [24],
      },
    ]);
    expect(out[0].content).toBe("what time is it?");
  });

  it("strips a trailing clientId marker from a normal message", () => {
    const out = convertToThreadMessages([
      {
        role: "user",
        content: "hello there\n<!-- clientId:abc-123 -->",
        messageId: "cmd3",
        transcriptSeqs: [22],
      },
    ]);
    expect(out[0].content).toBe("hello there");
  });
});

describe("message-converter voice recording state", () => {
  it("carries the optimistic transcription state into message metadata", () => {
    const out = convertToThreadMessages([
      {
        role: "user",
        content: [{ type: "audio", url: "blob:https://player-one.test/voice" }],
        messageId: "client:voice-1",
        voiceTranscriptionPending: true,
      },
    ]);

    expect(out).toHaveLength(1);
    expect(out[0].metadata?.custom).toMatchObject({ voiceTranscriptionPending: true });
  });

  it("reserves an audio part from the persisted manifest while its URL is signed", () => {
    const manifest = JSON.stringify([
      {
        workspaceId: "agent-workspace",
        path: "attachments/2026/jul/14/recording.webm",
        fileName: "recording.webm",
        mimeType: "audio/webm",
        size: 4_096,
        origin: "voice-recorder",
      },
    ]);
    const out = convertToThreadMessages([
      {
        role: "user",
        content: `The transcribed words.\n\n<chat-attachments>${manifest}</chat-attachments>`,
        messageId: "voice-2",
        transcriptSeqs: [42],
      },
    ]);

    expect(out).toHaveLength(1);
    expect(out[0].content).toEqual([
      { type: "text", text: "The transcribed words." },
      {
        type: "audio",
        url: "",
        filename: "recording.webm",
        mimeType: "audio/webm",
        workspaceId: "agent-workspace",
        path: "attachments/2026/jul/14/recording.webm",
        size: 4_096,
        origin: "voice-recorder",
      },
    ]);
  });
});

describe("message-converter model-change account metadata", () => {
  it("carries credential type through seeded and paged history", () => {
    const raw = {
      role: "system",
      content: "Switched model",
      __playerOne: {
        id: "model-change-account",
        seq: 7_100,
        kind: "model_change",
        provider: "anthropic",
        modelId: "claude-opus-4-8",
        credentialType: "api-key",
        thinkingLevel: "high",
      },
    };

    expect(extractSeedMeta(raw).modelChange).toEqual({
      provider: "anthropic",
      modelId: "claude-opus-4-8",
      credentialType: "api-key",
      thinkingLevel: "high",
    });

    const mapped = mapRawChatMessages([raw]);
    expect(mapped[0].modelChange).toEqual({
      provider: "anthropic",
      modelId: "claude-opus-4-8",
      credentialType: "api-key",
      thinkingLevel: "high",
    });
    expect(convertToThreadMessages(mapped)[0].metadata?.custom?.modelChange).toEqual(
      mapped[0].modelChange,
    );
  });

  // #331: the agent can switch the session's model itself, and the divider is
  // the surface an operator actually sees. The actor has to survive both hops
  // (seed metadata and the raw-message map) or the divider silently drops it.
  it("carries the agent actor through to the model-change divider metadata", () => {
    const raw = {
      role: "system",
      content: "Switched model",
      __playerOne: {
        id: "model-change-by-agent",
        seq: 7_101,
        kind: "model_change",
        provider: "cloud-ollama",
        modelId: "deepseek-v4-flash",
        initiatedBy: "agent",
        thinkingLevel: "medium",
      },
    };

    expect(extractSeedMeta(raw).modelChange?.initiatedBy).toBe("agent");

    const mapped = mapRawChatMessages([raw]);
    expect(mapped[0].modelChange?.initiatedBy).toBe("agent");
    expect(
      (convertToThreadMessages(mapped)[0].metadata?.custom?.modelChange as { initiatedBy?: string })
        ?.initiatedBy,
    ).toBe("agent");
  });

  it("carries Auto as the actor of a model it chose", () => {
    const raw = {
      role: "system",
      content: "Switched model",
      __playerOne: { id: "model-change-by-auto", seq: 7_103, kind: "model_change", provider: "openai", modelId: "gpt-5.5", initiatedBy: "auto" },
    };
    expect(extractSeedMeta(raw).modelChange?.initiatedBy).toBe("auto");
    expect(mapRawChatMessages([raw])[0].modelChange?.initiatedBy).toBe("auto");
  });

  it("leaves an operator model switch unattributed", () => {
    const raw = {
      role: "system",
      content: "Switched model",
      __playerOne: {
        id: "model-change-by-operator",
        seq: 7_102,
        kind: "model_change",
        provider: "openai",
        modelId: "gpt-5.5",
      },
    };

    expect(extractSeedMeta(raw).modelChange?.initiatedBy).toBeUndefined();
    expect(mapRawChatMessages([raw])[0].modelChange?.initiatedBy).toBeUndefined();
  });

  it("renders only the latest state of each exec approval lifecycle", () => {
    const entry = (seq: number, event: "requested" | "resolved" | "completed"): RawChatMessage => ({
      role: "user",
      content: `[system] command ${event}`,
      transcriptSeqs: [seq],
      system: {
        type: "exec-approval",
        severity: event === "completed" ? "info" : "warn",
        data: {
          source: "exec-approval",
          event,
          approvalId: "approval-lifecycle-test",
          command: "echo ready",
        },
      },
    });

    const output = convertToThreadMessages([
      entry(7_201, "requested"),
      entry(7_202, "resolved"),
      entry(7_203, "completed"),
    ]);

    expect(output).toHaveLength(1);
    expect(output[0].metadata?.custom?.system).toMatchObject({
      type: "exec-approval",
      data: {
        event: "completed",
        approvalId: "approval-lifecycle-test",
      },
    });
  });

  it("renders only the latest state of each vault approval lifecycle", () => {
    // Without the collapse the pending card with its Approve button stays on
    // screen next to the approved one, so the operator can press a decision
    // that has already been made.
    const entry = (seq: number, event: "requested" | "resolved"): RawChatMessage => ({
      role: "user",
      content: `[system] vault access ${event}`,
      transcriptSeqs: [seq],
      system: {
        type: "vault-approval",
        severity: event === "resolved" ? "info" : "warn",
        data: {
          source: "vault-approval",
          event,
          requestId: "vault-lifecycle-test",
          itemName: "Billing API key",
          ...(event === "resolved" ? { decision: "approve" } : {}),
        },
      },
    });

    const output = convertToThreadMessages([entry(7_301, "requested"), entry(7_302, "resolved")]);

    expect(output).toHaveLength(1);
    expect(output[0].metadata?.custom?.system).toMatchObject({
      type: "vault-approval",
      data: { event: "resolved", decision: "approve", requestId: "vault-lifecycle-test" },
    });
  });

  it("renders only the latest state of each permission request", () => {
    // The request's card and the answer delivered back into the chat share one
    // rollup: after a reload only the answer's one line should show.
    const entry = (seq: number, event: "requested" | "approved"): RawChatMessage => ({
      role: "user",
      content: `[system] permission request ${event}`,
      transcriptSeqs: [seq],
      system: {
        type: "permission-request",
        severity: "info",
        data: { source: "permission-request", event, requestId: "permission-lifecycle-test" },
      },
    });

    const output = convertToThreadMessages([entry(7_351, "requested"), entry(7_352, "approved")]);

    expect(output).toHaveLength(1);
    expect(output[0].metadata?.custom?.system).toMatchObject({
      type: "permission-request",
      data: { event: "approved", requestId: "permission-lifecycle-test" },
    });
  });

  it("never merges an exec approval and a vault approval that share an id", () => {
    // The two families are keyed by different data fields, so the fold
    // namespaces by type rather than trusting the raw id to be unique.
    const shared = "same-id";
    const output = convertToThreadMessages([
      {
        role: "user",
        content: "[system] command requested",
        transcriptSeqs: [7_401],
        system: {
          type: "exec-approval",
          severity: "warn",
          data: { source: "exec-approval", event: "requested", approvalId: shared, command: "ls" },
        },
      },
      {
        role: "user",
        content: "[system] vault access requested",
        transcriptSeqs: [7_402],
        system: {
          type: "vault-approval",
          severity: "warn",
          data: { source: "vault-approval", event: "requested", requestId: shared },
        },
      },
    ]);

    expect(output).toHaveLength(2);
  });

  // The optimistic bubble and the durable transcript row are separate storage
  // objects. If they convert to different ids, assistant-ui unmounts one card
  // and mounts another as the send settles, replaying the entrance animations
  // -- which popped the operator avatar twice, about a second apart.
  describe("optimistic send identity", () => {
    const clientId = "b6f1c0d2-0000-4000-8000-000000000001";

    it("keeps one id across the optimistic-to-durable handover", () => {
      const optimistic = convertToThreadMessages([
        {
          role: "user",
          content: "hello",
          messageId: `client:${clientId}`,
          clientId,
        },
      ]);
      const durable = convertToThreadMessages([
        {
          role: "user",
          content: "hello",
          messageId: "entry-9001",
          clientId,
          transcriptSeqs: [9001],
        },
      ]);

      expect(optimistic[0].id).toBe(`msg-client-${clientId}`);
      expect(durable[0].id).toBe(optimistic[0].id);
    });

    it("still keys server-originated rows on their transcript seq", () => {
      const out = convertToThreadMessages([
        { role: "user", content: "from a channel", messageId: "entry-9002", transcriptSeqs: [9002] },
      ]);

      expect(out[0].id).toBe("msg-seq-9002");
    });

    it("gives two different sends two different ids", () => {
      const out = convertToThreadMessages([
        { role: "user", content: "first", messageId: "client:a", clientId: "a" },
        { role: "user", content: "second", messageId: "client:b", clientId: "b" },
      ]);

      expect(out.map((message) => message.id)).toEqual(["msg-client-a", "msg-client-b"]);
    });
  });
});

describe("message-converter failed attempts (#510)", () => {
  // The witness from the issue: one question, three attempts on the same model,
  // the first two dying mid-stream after they had already produced text. All
  // three are assistant rows and all three are consecutive.
  const overloadedRun = () =>
    mapRawChatMessages([
      { role: "user", content: "what's the capital of Portugal?", __playerOne: { seq: 1 } },
      {
        role: "assistant",
        content: [{ type: "text", text: "Lisbon. But an important caveat for your comp" }],
        model: "kimi-k3",
        provider: "moonshot",
        stopReason: "error",
        __playerOne: { seq: 2 },
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Lisbon. But for your comparison, this doesn" }],
        model: "kimi-k3",
        provider: "moonshot",
        stopReason: "error",
        __playerOne: { seq: 3 },
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Lisbon is the capital of Portugal." }],
        model: "kimi-k3",
        provider: "moonshot",
        stopReason: "stop",
        __playerOne: { seq: 4 },
      },
    ]);

  it("keeps a failed attempt's partial out of the answer that replaced it", () => {
    const converted = convertToThreadMessages(overloadedRun());

    // Three separate bubbles, not one. Merged, the reader saw the same answer
    // twice in slightly different words with nothing marking either copy.
    expect(converted.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "assistant",
      "assistant",
    ]);
    expect(converted[1].metadata?.custom?.failedAttempt).toEqual({ reason: "error" });
    expect(converted[2].metadata?.custom?.failedAttempt).toEqual({ reason: "error" });
    // The direction that matters most: the surviving answer is NOT marked, or
    // the banner would sit over the only authoritative copy on screen.
    expect(converted[3].metadata?.custom?.failedAttempt).toBeUndefined();
  });

  it("marks an aborted partial by its own reason, not as an error", () => {
    const converted = convertToThreadMessages(
      mapRawChatMessages([
        {
          role: "assistant",
          content: [{ type: "text", text: "Starting on the migration" }],
          stopReason: "aborted",
          __playerOne: { seq: 1 },
        },
      ]),
    );

    expect(converted[0].metadata?.custom?.failedAttempt).toEqual({ reason: "aborted" });
  });

  it("still folds a failed attempt that produced nothing, and keeps its usage", () => {
    // ~90% of failed assistant rows are this: a provider 429 or 401 that landed
    // before a single token. They render nothing, so holding them apart would
    // drop them at the converter's empty-message check and lose real spend from
    // the footer in exchange for nothing on screen.
    const converted = convertToThreadMessages(
      mapRawChatMessages([
        {
          role: "assistant",
          content: [],
          stopReason: "error",
          usage: { input: 900, output: 0 },
          __playerOne: { seq: 1 },
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "Lisbon." }],
          stopReason: "stop",
          usage: { input: 900, output: 40 },
          __playerOne: { seq: 2 },
        },
      ]),
    );

    expect(converted).toHaveLength(1);
    expect(converted[0].metadata?.custom?.usage).toMatchObject({ input: 1800, output: 40 });
    // The marker must not ride `...prev` onto the merged row: nothing that
    // failed is visible in it.
    expect(converted[0].metadata?.custom?.failedAttempt).toBeUndefined();
  });

  // The shape above has usage on BOTH rows, which is not the shape that costs
  // anything. On mai, of the content-less failed attempts followed by an answer,
  // 2,614 carry `totalTokens: 0` (429 rate-limit rows, where there is nothing to
  // preserve) and only 8 carry real tokens -- and in every one of those it is the
  // FAILED row that holds them while the answer holds none. Session 23353e11 is
  // the extreme: 300,254 tokens on the failure, 0 on the answer that replaced it.
  // Those 300k exist in the footer only because the merge keeps `previous` when
  // `next` has nothing, so that guard is what this pins. A test where both rows
  // carry usage cannot see it.
  it("keeps a failed attempt's tokens when the answer that replaced it carries none", () => {
    const withoutUsageOnTheAnswer = convertToThreadMessages(
      mapRawChatMessages([
        {
          role: "assistant",
          content: [],
          stopReason: "error",
          usage: { input: 300_154, output: 100 },
          __playerOne: { seq: 1 },
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "Lisbon." }],
          stopReason: "stop",
          __playerOne: { seq: 2 },
        },
      ]),
    );

    expect(withoutUsageOnTheAnswer).toHaveLength(1);
    expect(withoutUsageOnTheAnswer[0].metadata?.custom?.usage).toMatchObject({
      input: 300_154,
      output: 100,
    });

    // And the same when the answer reports a usage object that is all zeros,
    // which is the other way the wire spells "this row cost nothing".
    const zeroUsageOnTheAnswer = convertToThreadMessages(
      mapRawChatMessages([
        {
          role: "assistant",
          content: [],
          stopReason: "error",
          usage: { input: 300_154, output: 100 },
          __playerOne: { seq: 1 },
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "Lisbon." }],
          stopReason: "stop",
          usage: { input: 0, output: 0 },
          __playerOne: { seq: 2 },
        },
      ]),
    );

    expect(zeroUsageOnTheAnswer[0].metadata?.custom?.usage).toMatchObject({
      input: 300_154,
      output: 100,
    });
    expect(zeroUsageOnTheAnswer[0].metadata?.custom?.failedAttempt).toBeUndefined();
  });

  it("reads the marker off the wire and leaves an ordinary stop reason alone", () => {
    const mapped = mapRawChatMessages([
      { role: "assistant", content: [{ type: "text", text: "a" }], stopReason: "error" },
      { role: "assistant", content: [{ type: "text", text: "b" }], stopReason: "aborted" },
      { role: "assistant", content: [{ type: "text", text: "c" }], stopReason: "stop" },
      { role: "assistant", content: [{ type: "text", text: "d" }], stopReason: "toolCall" },
      { role: "assistant", content: [{ type: "text", text: "e" }] },
    ]);

    expect(mapped.map((message) => message.failedAttempt)).toEqual([
      { reason: "error" },
      { reason: "aborted" },
      undefined,
      undefined,
      undefined,
    ]);
  });
});

// #807: a call the runtime rewrote into tools_load carries the model's
// arguments as `call`, and the result is that tool's. The card shows the tool
// that ran, with its arguments, not a "Tools loaded" widget.
describe("message-converter tools_load carrying a call", () => {
  function run(id: string, args: Record<string, unknown>, resultText: string): RawChatMessage[] {
    return [
      {
        role: "assistant",
        content: [{ type: "toolCall", id, name: "tools_load", arguments: args }],
      },
      {
        role: "toolResult",
        content: [{ type: "text", text: resultText }],
        toolCallId: id,
        toolName: "tools_load",
      },
    ];
  }

  function toolParts(messages: RawChatMessage[]) {
    return convertToThreadMessages(messages)
      .flatMap((message) => message.content as ReadonlyArray<{ type: string }>)
      .filter((part): part is { type: "tool-call"; toolName: string; args?: unknown; result?: unknown } =>
        part.type === "tool-call");
  }

  it("shows the carried call as the tool it ran, with its arguments and result", () => {
    const [part] = toolParts(
      run(
        "carried-1",
        { tools: ["write"], call: { path: "canvas/scene.html", content: "<html></html>" } },
        "Successfully wrote 13 bytes to canvas/scene.html",
      ),
    );

    expect(part?.toolName).toBe("write");
    expect(part?.args).toEqual({ path: "canvas/scene.html", content: "<html></html>" });
    expect(JSON.stringify(part?.result)).toContain("Successfully wrote 13 bytes");
  });

  it("leaves an ordinary tools_load as it is", () => {
    const [part] = toolParts(run("plain-1", { tools: ["write"] }, JSON.stringify({ status: "ok", loaded: ["write"] })));

    expect(part?.toolName).toBe("tools_load");
    expect(part?.args).toEqual({ tools: ["write"] });
  });
});

describe("message-converter channel photos in the sender's bubble", () => {
  const photoManifest = `<chat-attachments>${JSON.stringify([
    {
      workspaceId: "ws-main",
      path: "media/inbound/file_133---6f1c2d3e-0000-4000-8000-000000000001.jpg",
      fileName: "file_133.jpg",
      mimeType: "image/jpeg",
      size: 95_708,
    },
  ])}</chat-attachments>`;

  it("shows the caption alone before the photo is signed, never the manifest", () => {
    // How the runtime stores an inbound channel photo: the caption and the
    // manifest in one text block, plus the model's inline copy, which history
    // hands over without its bytes.
    const out = convertToThreadMessages([
      {
        role: "user",
        content: [
          { type: "text", text: `look at this\n\n${photoManifest}` },
          { type: "image", omitted: true, bytes: 95_708, mimeType: "image/jpeg" },
        ],
        messageId: "tg-1",
        transcriptSeqs: [7],
      },
    ]);

    expect(out).toHaveLength(1);
    expect(out[0].content).toBe("look at this");
  });

  it("reserves a card for a document sent without words", () => {
    const manifest = `<chat-attachments>${JSON.stringify([
      {
        workspaceId: "ws-main",
        path: "media/inbound/report---6f1c2d3e-0000-4000-8000-000000000002.pdf",
        fileName: "report.pdf",
        mimeType: "application/pdf",
        size: 2_048,
      },
    ])}</chat-attachments>`;
    const out = convertToThreadMessages([
      { role: "user", content: [{ type: "text", text: manifest }], messageId: "tg-2", transcriptSeqs: [8] },
    ]);

    expect(out[0].content).toEqual([
      {
        type: "file",
        data: "",
        filename: "report.pdf",
        mimeType: "application/pdf",
        workspaceId: "ws-main",
        path: "media/inbound/report---6f1c2d3e-0000-4000-8000-000000000002.pdf",
        size: 2_048,
      },
    ]);
  });

  it("draws a channel voice note exactly as a web voice note", () => {
    // Both are stored as the transcript, then the recording's manifest with
    // origin voice-recorder; the web row may arrive as a string, a channel
    // row as text blocks.
    const manifest = `<chat-attachments>${JSON.stringify([
      {
        workspaceId: "ws-main",
        path: "media/inbound/voice---6f1c2d3e-0000-4000-8000-000000000001.ogg",
        fileName: "voice.ogg",
        mimeType: "audio/ogg",
        size: 9,
        origin: "voice-recorder",
      },
    ])}</chat-attachments>`;
    const text = `remind me to call the bank\n\n${manifest}`;
    const web = convertToThreadMessages([{ role: "user", content: text, messageId: "web-voice", transcriptSeqs: [20] }]);
    const channel = convertToThreadMessages([
      { role: "user", content: [{ type: "text", text }], messageId: "tg-voice", transcriptSeqs: [21] },
    ]);

    expect(channel[0].content).toEqual(web[0].content);
    expect(web[0].content).toEqual([
      { type: "text", text: "remind me to call the bank" },
      expect.objectContaining({ type: "audio", filename: "voice.ogg", origin: "voice-recorder" }),
    ]);
  });

  it("plays an older voice note as audio, never as a picture", async () => {
    // What the runtime hands over for a Telegram voice note stored with the old
    // note in front: one audio block naming its media-store file.
    const voicePath = "/state/media/inbound/file_140---6f1c2d3e-0000-4000-8000-000000000003.ogg";
    const content = [{ type: "audio", mediaPath: voicePath, fileName: "file_140.ogg", mimeType: "audio/ogg; codecs=opus" }];

    const signed = await hydrateMediaPathBlocks(content, async () => "https://player-one.test/signed/voice");
    const out = convertToThreadMessages([{ role: "user", content: signed!, messageId: "tg-4", transcriptSeqs: [10] }]);

    expect(out[0].content).toEqual([
      expect.objectContaining({
        type: "audio",
        url: "https://player-one.test/signed/voice",
        filename: "file_140.ogg",
        mimeType: "audio/ogg; codecs=opus",
      }),
    ]);
    expect(JSON.stringify(out)).not.toContain('"type":"image"');
    // What the sender's bubble takes from those parts: a player, no picture.
    const parts = out[0].content as Array<{ type?: string; url?: string }>;
    expect(extractAudioParts(parts)).toEqual(["https://player-one.test/signed/voice"]);
    expect(extractImageParts(parts as Parameters<typeof extractImageParts>[0])).toEqual([]);
  });

  it("draws an older message's photo from its signed media-store link, under the caption", async () => {
    // What the runtime hands over for a message stored with the old note in
    // front (gateway/chat-sanitize.ts): the caption, then the file by path.
    const content = [
      { type: "text", text: "look at this" },
      {
        type: "image",
        mediaPath: "/state/media/inbound/file_133---6f1c2d3e-0000-4000-8000-000000000001.jpg",
        fileName: "file_133.jpg",
        mimeType: "image/jpeg",
      },
    ];
    // Before signing, the bubble shows the words and no broken picture.
    expect(convertToThreadMessages([{ role: "user", content, messageId: "tg-3", transcriptSeqs: [9] }])[0].content).toBe(
      "look at this",
    );

    const signed = await hydrateMediaPathBlocks(content, async (mediaPath) => `https://player-one.test/signed?p=${encodeURIComponent(mediaPath)}`);
    const out = convertToThreadMessages([{ role: "user", content: signed!, messageId: "tg-3", transcriptSeqs: [9] }]);

    expect(out[0].content).toEqual([
      { type: "text", text: "look at this" },
      expect.objectContaining({
        type: "image",
        image: `https://player-one.test/signed?p=${encodeURIComponent("/state/media/inbound/file_133---6f1c2d3e-0000-4000-8000-000000000001.jpg")}`,
        filename: "file_133.jpg",
        mimeType: "image/jpeg",
      }),
    ]);
    expect(JSON.stringify(out)).not.toContain("[media attached");
  });
});

// An assistant-role row can carry a team-chat record (an outgoing send stored as the sender's own message). The reply
// merge looked only at the roles, so such a row was folded into the reply before it: it kept that reply's (absent)
// record, lost its own, and its words drew as one more paragraph of the reply. The thread layout reads `teamChat` to
// tell a message between agents from the agent's own reply, so the converter has to keep them apart
// (lib/thread-layout, T-caa759935e8b).
describe("message-converter keeps a team-chat record apart from the reply around it", () => {
  const record = (runId: string) => ({
    threadId: "thread-1",
    fromAgentId: "main",
    fromSessionKey: "agent:main:main",
    toAgentId: "researcher",
    toSessionKey: "agent:researcher:main",
    deliveryMode: "wake" as const,
    direction: "outgoing" as const,
    runId,
  });
  const reply = (text: string, messageId: string, seq: number): RawChatMessage => ({
    role: "assistant",
    content: text,
    messageId,
    transcriptSeqs: [seq],
  });
  const send = (text: string, messageId: string, seq: number, runId: string): RawChatMessage => ({
    role: "assistant",
    content: text,
    messageId,
    transcriptSeqs: [seq],
    teamChat: record(runId),
  });

  it("does not fold an assistant-role record into the reply before it", () => {
    const rows = convertToThreadMessages([reply("Asking the researcher.", "a1", 1), send("Please research X", "t1", 2, "run-1")]);
    expect(rows).toHaveLength(2);
    expect(rows[0].metadata?.custom?.teamChat).toBeUndefined();
    expect(rows[1].metadata?.custom?.teamChat).toMatchObject({ runId: "run-1", direction: "outgoing" });
    expect(JSON.stringify(rows[0].content)).not.toContain("Please research X");
  });

  it("does not fold the reply after a record into the record", () => {
    const rows = convertToThreadMessages([send("Please research X", "t1", 1, "run-1"), reply("Back with the answer.", "a2", 2)]);
    expect(rows).toHaveLength(2);
    expect(rows[0].metadata?.custom?.teamChat).toMatchObject({ runId: "run-1" });
    expect(rows[1].metadata?.custom?.teamChat).toBeUndefined();
    expect(JSON.stringify(rows[0].content)).not.toContain("Back with the answer.");
  });

  it("keeps two records in a row as two, each with its own exchange", () => {
    const rows = convertToThreadMessages([
      send("Please research X", "t1", 1, "run-1"),
      send("Also check Y", "t2", 2, "run-2"),
    ]);
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => (row.metadata?.custom?.teamChat as { runId?: string } | undefined)?.runId)).toEqual([
      "run-1",
      "run-2",
    ]);
  });

  it("still folds two replies of one agent into one", () => {
    const rows = convertToThreadMessages([reply("First half.", "a1", 1), reply("Second half.", "a2", 2)]);
    expect(rows).toHaveLength(1);
  });
});

describe("Arc's sentence on a message a coding harness refused", () => {
  const until = new Date(Date.now() + 3_600_000).toISOString();
  const sentence = `Antigravity CLI was not started: it is at its limit until ${until}.`;
  const textOf = (row: Record<string, unknown>) => JSON.stringify(mapRawChatMessages([row])[0]?.content);
  const blocks = [{ type: "text", text: sentence }];

  it("shows its times as the reader's own", () => {
    for (const content of [blocks, sentence]) {
      const shown = textOf({ role: "assistant", content, [HARNESS_REFUSAL_FIELD]: true });
      expect(shown).toContain(localizeInstantsInText(sentence));
      expect(shown).not.toContain(until);
    }
  });

  it("changes nothing in a reply without the mark, or in a person's message", () => {
    expect(textOf({ role: "assistant", content: blocks })).toContain(sentence);
    expect(textOf({ role: "user", content: blocks, [HARNESS_REFUSAL_FIELD]: true })).toContain(sentence);
  });

  it("goes by the runtime's own mark", () => {
    const source = readFileSync(resolve(process.cwd(), "..", "runtime/src/sessions/harness-refusal-row.ts"), "utf8");
    expect(source).toContain(`export const HARNESS_REFUSAL_FIELD = "${HARNESS_REFUSAL_FIELD}";`);
  });
});
