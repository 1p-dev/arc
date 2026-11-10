import { Agent, type AgentMessage, type AgentTool, type StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { Type } from "@sinclair/typebox";
import { describe, expect, it, vi } from "vitest";
import {
  isAgentTurnContextMessage,
  isPinnedFilesMessage,
  prepareSystemMessagesForModel,
} from "../../system-message-context.js";
import { buildPinnedFilesEntry, type PreparedPinnedFiles } from "../pinned-files-context.js";
import { attachPinnedFiles } from "./attach-pinned-files.js";
import { attachTrailingModelContext } from "./attach-trailing-model-context.js";

// Arc: a session's pinned files reach its model before the first model call
// and again after every compaction, as an append-only `pinned-files` entry, and
// never twice while a copy is in view. These drive the real pi agent loop, so
// the polls, calls and tool results are the ones production makes.

const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const model: Model<"openai-completions"> = {
  id: "pinned-files-model",
  name: "Pinned files model",
  api: "openai-completions",
  provider: "pinned-files-provider",
  baseUrl: "https://example.invalid",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 16_000,
  maxTokens: 2_048,
};

const DIRECTIVE_V1 = '<pinned-file path="arc/DIRECTIVE.md">\nKeep the release notes current.\n</pinned-file>';
const DIRECTIVE_V2 = '<pinned-file path="arc/DIRECTIVE.md">\nShip the release notes today.\n</pinned-file>';

function prepared(text: string): PreparedPinnedFiles {
  return { text, files: 1, unreadable: 0, bytes: text.length };
}

function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage,
    stopReason,
    timestamp: 1,
  };
}

function completed(message: AssistantMessage) {
  const stream = createAssistantMessageEventStream();
  stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message });
  stream.end();
  return stream;
}

const readTool = {
  name: "read",
  label: "Read",
  description: "Read a file.",
  parameters: Type.Object({ path: Type.String() }),
  execute: vi.fn(async () => ({ content: [{ type: "text" as const, text: "notes" }], details: {} })),
} satisfies AgentTool;

/** An agent whose model calls one tool on its first call and then answers; records every call's messages. */
function agentWith(messages: AgentMessage[]) {
  const requests: AgentMessage[][] = [];
  let calls = 0;
  const streamFn = vi.fn<StreamFn>((_model, context) => {
    requests.push([...(context.messages as AgentMessage[])]);
    calls += 1;
    if (calls === 1) {
      return completed(
        assistant(
          [{ type: "toolCall", id: `read-${calls}`, name: "read", arguments: { path: "notes.md" } }],
          "toolUse",
        ),
      );
    }
    return completed(assistant([{ type: "text", text: "Done." }], "stop"));
  });
  const agent = new Agent({ initialState: { model, tools: [readTool], messages }, streamFn });
  return { agent, requests };
}

/**
 * Copies counted by what they carry, not by the predicate under test, so a
 * copy the attach fails to recognise (a replayed one without its stamp) still
 * counts, and a second copy shows.
 */
const copiesIn = (messages: readonly unknown[]) =>
  messages.filter((message) => JSON.stringify(message).includes("pinned-file path="));

/** A pinned-files copy as the next attempt reads it back: converted, its typed metadata gone. */
function replayedCopy(text: string): AgentMessage {
  const [converted] = prepareSystemMessagesForModel([buildPinnedFilesEntry(text)]);
  expect((converted as unknown as Record<string, unknown>).playerOneSystem).toBeUndefined();
  return converted;
}

const operator = (text: string): AgentMessage => ({ role: "user", content: text, timestamp: 1 }) as AgentMessage;
const reply = (text: string): AgentMessage => assistant([{ type: "text", text }], "stop") as AgentMessage;

describe("the pinned files reach the model (attach-pinned-files)", () => {
  it("before the first model call of a session, right after its first message", async () => {
    const { agent, requests } = agentWith([]);
    attachPinnedFiles(agent, { prepared: prepared(DIRECTIVE_V1) });
    await agent.prompt("Start on the release notes.");

    const first = requests[0];
    expect(first.map((message) => message.role)).toEqual(["user", "user"]);
    expect(isPinnedFilesMessage(first[1])).toBe(true);
    expect(JSON.stringify(first[1])).toContain("Keep the release notes current.");
    expect((first[1] as { playerOneSystem?: { type?: string } }).playerOneSystem?.type).toBe("pinned-files");
  });

  it("is written once: every later call of the run carries the same copy and nothing is added", async () => {
    const { agent, requests } = agentWith([]);
    attachPinnedFiles(agent, { prepared: prepared(DIRECTIVE_V1) });
    await agent.prompt("Start.");

    expect(requests).toHaveLength(2);
    // Call 2 is call 1 with the tool turn appended: nothing sent is edited.
    expect(requests[1].slice(0, requests[0].length)).toEqual(requests[0]);
    expect(copiesIn(requests[1])).toHaveLength(1);
    // The copy is persisted in order, so the next turn on this agent adds none.
    await agent.prompt("Carry on.");
    expect(copiesIn(agent.state.messages)).toHaveLength(1);
  });

  it("is written again after a compaction left no copy in view, after the checkpoint", async () => {
    const checkpoint = {
      role: "compactionSummary",
      summary: "<player-one-checkpoint>Earlier work.</player-one-checkpoint>",
      tokensBefore: 9_000,
      timestamp: 1,
    } as unknown as AgentMessage;
    const { agent } = agentWith([checkpoint, operator("Where were we?"), reply("On the notes.")]);
    attachPinnedFiles(agent, { prepared: prepared(DIRECTIVE_V2) });
    await agent.prompt("Carry on.");

    const messages = agent.state.messages;
    const copyIndex = messages.findIndex(isPinnedFilesMessage);
    expect(copiesIn(messages)).toHaveLength(1);
    expect(copyIndex).toBeGreaterThan(messages.indexOf(checkpoint));
    // Read fresh for this delivery: the text this attempt prepared.
    expect(JSON.stringify(messages[copyIndex])).toContain("Ship the release notes today.");
  });

  it.each([
    ["as stored", () => buildPinnedFilesEntry(DIRECTIVE_V1)],
    ["as replayed after a reload", () => replayedCopy(DIRECTIVE_V1)],
  ])(
    "is not added while a copy is in view %s: a cancelled, failed or skipped compaction loses nothing and doubles nothing",
    async (_shape, copy) => {
      const { agent, requests } = agentWith([operator("Start."), copy(), reply("Started.")]);
      attachPinnedFiles(agent, { prepared: prepared(DIRECTIVE_V1) });
      await agent.prompt("Carry on.");

      for (const request of requests) {
        expect(copiesIn(request)).toHaveLength(1);
      }
    },
  );

  it("is not re-sent because a file changed while a copy is in view: a change is told, and read at the next delivery", async () => {
    const { agent, requests } = agentWith([operator("Start."), buildPinnedFilesEntry(DIRECTIVE_V1), reply("Started.")]);
    attachPinnedFiles(agent, { prepared: prepared(DIRECTIVE_V2) });
    await agent.prompt("The directive changed: ship today.");

    expect(copiesIn(requests.at(-1) ?? [])).toHaveLength(1);
    expect(JSON.stringify(requests.at(-1))).not.toContain("Ship the release notes today.");
  });

  // Review finding 3: a compaction keeps its retained trail after the summary,
  // so a copy kept there is in the context but older than the compaction. An
  // edit made before the compaction must still be read after it.
  it("a copy kept from before the latest compaction does not count: the files are read again after it", async () => {
    const checkpoint = { role: "compactionSummary", summary: "Earlier work.", tokensBefore: 9_000, timestamp: 1_000 };
    const keptCopy = { ...buildPinnedFilesEntry(DIRECTIVE_V1), timestamp: 200 } as AgentMessage;
    const { agent } = agentWith([
      checkpoint as unknown as AgentMessage,
      { ...operator("Start."), timestamp: 100 } as AgentMessage,
      keptCopy,
      { ...reply("Started."), timestamp: 300 } as AgentMessage,
    ]);
    attachPinnedFiles(agent, { prepared: prepared(DIRECTIVE_V2) });
    await agent.prompt("Carry on.");

    const copies = copiesIn(agent.state.messages);
    expect(copies).toHaveLength(2);
    expect(JSON.stringify(copies.at(-1))).toContain("Ship the release notes today.");
  });

  it("a copy written after the latest compaction counts, so none is added", async () => {
    const checkpoint = { role: "compactionSummary", summary: "Earlier work.", tokensBefore: 9_000, timestamp: 1_000 };
    const freshCopy = { ...buildPinnedFilesEntry(DIRECTIVE_V1), timestamp: 1_200 } as AgentMessage;
    const { agent, requests } = agentWith([
      checkpoint as unknown as AgentMessage,
      { ...operator("Carry on."), timestamp: 1_100 } as AgentMessage,
      freshCopy,
      { ...reply("Carrying on."), timestamp: 1_300 } as AgentMessage,
    ]);
    attachPinnedFiles(agent, { prepared: prepared(DIRECTIVE_V2) });
    await agent.prompt("And the appendix?");

    for (const request of requests) {
      expect(copiesIn(request)).toHaveLength(1);
    }
  });

  it("a compaction summary with no time does not make every copy stale", async () => {
    const checkpoint = { role: "compactionSummary", summary: "Earlier work.", tokensBefore: 9_000 };
    const { agent, requests } = agentWith([checkpoint as unknown as AgentMessage]);
    attachPinnedFiles(agent, { prepared: prepared(DIRECTIVE_V1) });
    await agent.prompt("Start.");

    // One copy, written before the first call and carried by the second.
    expect(requests).toHaveLength(2);
    expect(copiesIn(requests[1])).toHaveLength(1);
  });

  // Arc lane D: `teammate` action=pin replaces a session's list. A copy counts
  // as in view only when it was made for the list pinned now.
  describe("a copy made for another list does not count", () => {
    const BOTH =
      '<pinned-file path="arc/DIRECTIVE.md">\nShip the release notes today.\n</pinned-file>\n\n<pinned-file path="arc/workers/SHARED.md">\nWorkers journal every five minutes.\n</pinned-file>';

    it.each([
      ["as stored", () => buildPinnedFilesEntry(DIRECTIVE_V1)],
      ["as replayed after a reload", () => replayedCopy(DIRECTIVE_V1)],
    ])("a changed list is delivered at the next model call, the old copy %s", async (_shape, copy) => {
      const { agent, requests } = agentWith([operator("Start."), copy(), reply("Started.")]);
      attachPinnedFiles(agent, { prepared: prepared(BOTH) });
      await agent.prompt("Carry on.");

      expect(copiesIn(requests[0])).toHaveLength(2);
      expect(JSON.stringify(copiesIn(requests[0]).at(-1))).toContain("Workers journal every five minutes.");
      // Delivered once: the call after carries the same two copies.
      expect(copiesIn(requests.at(-1) ?? [])).toHaveLength(2);
    });

    it("the newest copy decides: a list changed back to an earlier one is delivered again", async () => {
      const { agent, requests } = agentWith([
        operator("Start."),
        buildPinnedFilesEntry(DIRECTIVE_V1),
        buildPinnedFilesEntry(BOTH),
        reply("Started."),
      ]);
      attachPinnedFiles(agent, { prepared: prepared(DIRECTIVE_V1) });
      await agent.prompt("Carry on.");

      expect(copiesIn(requests[0])).toHaveLength(3);
      expect(JSON.stringify(copiesIn(requests[0]).at(-1))).not.toContain("arc/workers/SHARED.md");
    });

    // Review of lane D, finding 4: copies are append-only, so an earlier copy
    // stays in view; the new one must say a file it does not name is gone.
    it("a copy for a changed list says it replaces every earlier copy, so a dropped file is gone", async () => {
      const { agent, requests } = agentWith([operator("Start."), buildPinnedFilesEntry(BOTH), reply("Started.")]);
      attachPinnedFiles(agent, { prepared: prepared(DIRECTIVE_V1) });
      await agent.prompt("Carry on.");

      const latest = JSON.stringify(copiesIn(requests[0]).at(-1));
      expect(latest).toContain("replaces every earlier copy");
      expect(latest).toContain("a file not named here is no longer pinned");
    });

    it("the first copy of a session says nothing about earlier copies", async () => {
      const { agent, requests } = agentWith([]);
      attachPinnedFiles(agent, { prepared: prepared(DIRECTIVE_V1) });
      await agent.prompt("Start.");

      expect(JSON.stringify(copiesIn(requests[0]).at(-1))).not.toContain("replaces every earlier copy");
    });

    it("the 32 KiB cap holds across what is in view: a changed list whose text would pass it is named, not repeated", async () => {
      const big = `<pinned-file path="arc/BIG.md">\n${"b".repeat(30 * 1024)}\n</pinned-file>`;
      const next = `<pinned-file path="arc/NEXT.md">\n${"n".repeat(8 * 1024)}\n</pinned-file>`;
      const { agent, requests } = agentWith([operator("Start."), buildPinnedFilesEntry(big), reply("Started.")]);
      attachPinnedFiles(agent, { prepared: prepared(next) });
      await agent.prompt("Carry on.");

      const latest = JSON.stringify(copiesIn(requests[0]).at(-1));
      expect(latest).toContain('path=\\"arc/NEXT.md\\"');
      expect(latest).not.toContain("nnnnnnnn");
      expect(latest).toContain("after the next compaction");
      // It names the list, so it counts as in view and is not sent again.
      expect(copiesIn(requests.at(-1) ?? [])).toHaveLength(2);
    });

    it("the same files in another order are another list", async () => {
      const reordered =
        '<pinned-file path="arc/workers/SHARED.md">\nWorkers journal every five minutes.\n</pinned-file>\n\n<pinned-file path="arc/DIRECTIVE.md">\nShip the release notes today.\n</pinned-file>';
      const { agent, requests } = agentWith([operator("Start."), buildPinnedFilesEntry(BOTH), reply("Started.")]);
      attachPinnedFiles(agent, { prepared: prepared(reordered) });
      await agent.prompt("Carry on.");

      expect(copiesIn(requests[0])).toHaveLength(2);
    });
  });

  it("goes before the trailing context, so a trailing copy is still the last message of the call that sends it", async () => {
    const { agent, requests } = agentWith([]);
    attachPinnedFiles(agent, { prepared: prepared(DIRECTIVE_V1) });
    attachTrailingModelContext(agent, { runId: "pinned-run", trailingModelContext: "[Active surfaces: web chat]" });
    await agent.prompt("Start.");

    const first = requests[0];
    expect(isPinnedFilesMessage(first.at(-2))).toBe(true);
    expect(isAgentTurnContextMessage(first.at(-1))).toBe(true);
    expect(isPinnedFilesMessage(first.at(-1))).toBe(false);
  });

  it("restores the queues it wrapped when the attempt ends", () => {
    const agent = new Agent({ initialState: { model, tools: [], messages: [] }, streamFn: vi.fn<StreamFn>() });
    const queues = agent as unknown as { steeringQueue: { drain: unknown }; followUpQueue: { drain: unknown } };
    const steeringDrain = queues.steeringQueue.drain;
    const followUpDrain = queues.followUpQueue.drain;
    const detach = attachPinnedFiles(agent, { prepared: prepared(DIRECTIVE_V1) });
    expect(queues.steeringQueue.drain).not.toBe(steeringDrain);

    detach();

    expect(queues.steeringQueue.drain).toBe(steeringDrain);
    expect(queues.followUpQueue.drain).toBe(followUpDrain);
  });
});
