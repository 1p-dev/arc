import { Agent, type AgentMessage, type AgentTool, type StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { Type } from "@sinclair/typebox";
import { describe, expect, it, vi } from "vitest";
import { appendCompactionStatusToLiveSession } from "../../compaction-status.js";
import {
  isAgentTurnContextMessage,
  isPinnedFilesMessage,
  prepareSystemMessagesForModel,
} from "../../system-message-context.js";
import {
  buildPinnedFilesEntry,
  PINNED_FILES_HEADER,
  type PinnedBlock,
  type PreparedPinnedFiles,
  renderPinnedFilesText,
} from "../pinned-files-context.js";
import { attachPinnedFiles, persistPostCompactionPinnedFiles } from "./attach-pinned-files.js";
import { attachTrailingModelContext } from "./attach-trailing-model-context.js";

// A session's pinned files and notes reach its model before the first model
// call and again after every compaction, as an append-only `pinned-files`
// entry, and never twice while a copy is in view. These drive the real pi agent
// loop, so the polls, calls and tool results are the ones production makes.
// The DIRECTIVE strings are copies as lane B wrote them, already in stored
// transcripts: they must read the same as copies written now.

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

/** A block as `preparePinnedFiles` builds it: a file by its path, a note by its id. */
function block(key: string, body: string, kind: "file" | "note" = "file"): PinnedBlock {
  const open =
    kind === "file" ? `<pinned-file path=${JSON.stringify(key)}` : `<pinned-note id=${JSON.stringify(key)} by="you"`;
  const close = kind === "file" ? "</pinned-file>" : "</pinned-note>";
  return {
    key,
    full: `${open}>\n${body}\n${close}`,
    given: `${open} given="earlier" />`,
    hasText: true,
    bytes: body.length,
  };
}

function prepared(...blocks: PinnedBlock[]): PreparedPinnedFiles {
  const shape = { header: PINNED_FILES_HEADER, blocks };
  return { ...shape, text: renderPinnedFilesText(shape), unreadable: 0 };
}

const V1 = () => prepared(block("arc/DIRECTIVE.md", "Keep the release notes current."));
const V2 = () => prepared(block("arc/DIRECTIVE.md", "Ship the release notes today."));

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
  messages.filter((message) => /<pinned-(file path|note id)=/.test(JSON.stringify(message)));

/** A pinned-files copy as the next attempt reads it back: converted, its typed metadata gone. */
function replayedCopy(text: string): AgentMessage {
  const [converted] = prepareSystemMessagesForModel([buildPinnedFilesEntry(text)]);
  expect((converted as unknown as Record<string, unknown>).playerOneSystem).toBeUndefined();
  return converted;
}

const BOTH_TEXT =
  '<pinned-file path="arc/DIRECTIVE.md">\nKeep the release notes current.\n</pinned-file>\n\n<pinned-file path="arc/GONE.md">\nRemoved since.\n</pinned-file>';

const operator = (text: string): AgentMessage => ({ role: "user", content: text, timestamp: 1 }) as AgentMessage;
const reply = (text: string): AgentMessage => assistant([{ type: "text", text }], "stop") as AgentMessage;

describe("the pinned files reach the model (attach-pinned-files)", () => {
  it("before the first model call of a session, right after its first message", async () => {
    const { agent, requests } = agentWith([]);
    attachPinnedFiles(agent, { prepared: V1() });
    await agent.prompt("Start on the release notes.");

    const first = requests[0];
    expect(first.map((message) => message.role)).toEqual(["user", "user"]);
    expect(isPinnedFilesMessage(first[1])).toBe(true);
    expect(JSON.stringify(first[1])).toContain("Keep the release notes current.");
    expect((first[1] as { playerOneSystem?: { type?: string } }).playerOneSystem?.type).toBe("pinned-files");
  });

  it("is written once: every later call of the run carries the same copy and nothing is added", async () => {
    const { agent, requests } = agentWith([]);
    attachPinnedFiles(agent, { prepared: V1() });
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
    attachPinnedFiles(agent, { prepared: V2() });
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
      attachPinnedFiles(agent, { prepared: V1() });
      await agent.prompt("Carry on.");

      for (const request of requests) {
        expect(copiesIn(request)).toHaveLength(1);
      }
    },
  );

  it("is not re-sent because a file changed while a copy is in view: a change is told, and read at the next delivery", async () => {
    const { agent, requests } = agentWith([operator("Start."), buildPinnedFilesEntry(DIRECTIVE_V1), reply("Started.")]);
    attachPinnedFiles(agent, { prepared: V2() });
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
    attachPinnedFiles(agent, { prepared: V2() });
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
    attachPinnedFiles(agent, { prepared: V2() });
    await agent.prompt("And the appendix?");

    for (const request of requests) {
      expect(copiesIn(request)).toHaveLength(1);
    }
  });

  it("a compaction summary with no time does not make every copy stale", async () => {
    const checkpoint = { role: "compactionSummary", summary: "Earlier work.", tokensBefore: 9_000 };
    const { agent, requests } = agentWith([checkpoint as unknown as AgentMessage]);
    attachPinnedFiles(agent, { prepared: V1() });
    await agent.prompt("Start.");

    // One copy, written before the first call and carried by the second.
    expect(requests).toHaveLength(2);
    expect(copiesIn(requests[1])).toHaveLength(1);
  });

  // The `pins` tool adds and removes files and notes. A copy counts as in view
  // only when it was made for the pins held now.
  describe("a copy made for another list does not count", () => {
    const BOTH =
      '<pinned-file path="arc/DIRECTIVE.md">\nShip the release notes today.\n</pinned-file>\n\n<pinned-file path="arc/workers/SHARED.md">\nWorkers journal every five minutes.\n</pinned-file>';
    const both = () =>
      prepared(
        block("arc/DIRECTIVE.md", "Ship the release notes today."),
        block("arc/workers/SHARED.md", "Workers journal every five minutes."),
      );

    it.each([
      ["as stored", () => buildPinnedFilesEntry(DIRECTIVE_V1)],
      ["as replayed after a reload", () => replayedCopy(DIRECTIVE_V1)],
    ])("a changed list is delivered at the next model call, the old copy %s", async (_shape, copy) => {
      const { agent, requests } = agentWith([operator("Start."), copy(), reply("Started.")]);
      attachPinnedFiles(agent, { prepared: both() });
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
      attachPinnedFiles(agent, { prepared: V1() });
      await agent.prompt("Carry on.");

      expect(copiesIn(requests[0])).toHaveLength(3);
      expect(JSON.stringify(copiesIn(requests[0]).at(-1))).not.toContain("arc/workers/SHARED.md");
    });

    // Review of lane D, finding 4: copies are append-only, so an earlier copy
    // stays in view; the new one must say a file it does not name is gone.
    it("a copy for a changed list says it replaces every earlier copy, so a dropped file is gone", async () => {
      const { agent, requests } = agentWith([operator("Start."), buildPinnedFilesEntry(BOTH), reply("Started.")]);
      attachPinnedFiles(agent, { prepared: V1() });
      await agent.prompt("Carry on.");

      const latest = JSON.stringify(copiesIn(requests[0]).at(-1));
      expect(latest).toContain("replaces every earlier copy");
      expect(latest).toContain("one not named here is no longer pinned");
    });

    it("the first copy of a session says nothing about earlier copies", async () => {
      const { agent, requests } = agentWith([]);
      attachPinnedFiles(agent, { prepared: V1() });
      await agent.prompt("Start.");

      expect(JSON.stringify(copiesIn(requests[0]).at(-1))).not.toContain("replaces every earlier copy");
    });

    it("a copy for changed pins gives in full only what no copy in view gave: notes added one by one are never sent twice in a window", async () => {
      const big = "b".repeat(30 * 1024);
      const { agent, requests } = agentWith([
        operator("Start."),
        buildPinnedFilesEntry(
          renderPinnedFilesText({ header: PINNED_FILES_HEADER, blocks: [block("arc/BIG.md", big)] }),
        ),
        reply("Started."),
      ]);
      attachPinnedFiles(agent, {
        prepared: prepared(block("arc/BIG.md", big), block("text:0a1b2c3d", "My scope: the appendix.", "note")),
      });
      await agent.prompt("Carry on.");

      const latest = JSON.stringify(copiesIn(requests[0]).at(-1));
      expect(latest).toContain("My scope: the appendix.");
      expect(latest).toContain('path=\\"arc/BIG.md\\" given=\\"earlier\\"');
      expect(latest).not.toContain("bbbbbbbb");
      // It names every pin, so it counts as in view and is not sent again.
      expect(copiesIn(requests.at(-1) ?? [])).toHaveLength(2);
    });

    it("the same files in another order are another list", async () => {
      const { agent, requests } = agentWith([operator("Start."), buildPinnedFilesEntry(BOTH), reply("Started.")]);
      attachPinnedFiles(agent, {
        prepared: prepared(
          block("arc/workers/SHARED.md", "Workers journal every five minutes."),
          block("arc/DIRECTIVE.md", "Ship the release notes today."),
        ),
      });
      await agent.prompt("Carry on.");

      expect(copiesIn(requests[0])).toHaveLength(2);
    });
  });

  it("a pinned text is delivered at the start and again after a compaction, read from the pins", async () => {
    const note = () => prepared(block("text:9b1e22aa", "Keep notes in arc/work/lead.", "note"));
    const start = agentWith([]);
    attachPinnedFiles(start.agent, { prepared: note() });
    await start.agent.prompt("Start.");
    expect(JSON.stringify(copiesIn(start.requests[0]))).toContain("Keep notes in arc/work/lead.");

    const checkpoint = { role: "compactionSummary", summary: "Earlier work.", tokensBefore: 9_000, timestamp: 5_000 };
    const kept = { ...buildPinnedFilesEntry(note().text), timestamp: 4_000 } as AgentMessage;
    const after = agentWith([
      checkpoint as unknown as AgentMessage,
      kept,
      { ...reply("Done."), timestamp: 5_100 } as AgentMessage,
    ]);
    attachPinnedFiles(after.agent, { prepared: note() });
    await after.agent.prompt("Carry on.");
    const copies = copiesIn(after.agent.state.messages);
    expect(copies).toHaveLength(2);
    expect(JSON.stringify(copies.at(-1))).toContain("Keep notes in arc/work/lead.");
  });

  // Review of pins, should-fix 4: a copy kept in the retained trail is still in
  // the context, so the fresh copy after a compaction must say it replaces it.
  it("after a compaction that kept an older copy in its trail, the fresh copy says it replaces it", async () => {
    const checkpoint = { role: "compactionSummary", summary: "Earlier work.", tokensBefore: 9_000, timestamp: 1_000 };
    const kept = { ...buildPinnedFilesEntry(BOTH_TEXT), timestamp: 200 } as AgentMessage;
    const { agent } = agentWith([
      checkpoint as unknown as AgentMessage,
      kept,
      { ...reply("Started."), timestamp: 300 } as AgentMessage,
    ]);
    attachPinnedFiles(agent, { prepared: V1() });
    await agent.prompt("Carry on.");

    const latest = JSON.stringify(copiesIn(agent.state.messages).at(-1));
    expect(latest).toContain("Keep the release notes current.");
    expect(latest).toContain("replaces every earlier copy");
  });

  // Review of pins, should-fix 5: a copy that points at text given earlier is
  // current only while that text is in view.
  it("a copy whose given-earlier text has left the context is not current: the text is sent again", async () => {
    const pointing = renderPinnedFilesText(
      { header: PINNED_FILES_HEADER, blocks: [block("arc/DIRECTIVE.md", "Keep the release notes current.")] },
      { given: new Set(["arc/DIRECTIVE.md"]), replaces: true },
    );
    const { agent, requests } = agentWith([operator("Start."), buildPinnedFilesEntry(pointing), reply("Started.")]);
    attachPinnedFiles(agent, { prepared: V1() });
    await agent.prompt("Carry on.");

    expect(JSON.stringify(copiesIn(requests[0]).at(-1))).toContain("Keep the release notes current.");
  });

  it("goes before the trailing context, so a trailing copy is still the last message of the call that sends it", async () => {
    const { agent, requests } = agentWith([]);
    attachPinnedFiles(agent, { prepared: V1() });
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
    const detach = attachPinnedFiles(agent, { prepared: V1() });
    expect(queues.steeringQueue.drain).not.toBe(steeringDrain);

    detach();

    expect(queues.steeringQueue.drain).toBe(steeringDrain);
    expect(queues.followUpQueue.drain).toBe(followUpDrain);
  });
});

describe("post-compaction pinned files ahead of a waiting message (persistPostCompactionPinnedFiles)", () => {
  const checkpoint = (timestamp = 1_000): AgentMessage =>
    ({
      role: "compactionSummary",
      summary: "<player-one-checkpoint>Earlier work.</player-one-checkpoint>",
      tokensBefore: 9_000,
      timestamp,
    }) as unknown as AgentMessage;

  it("places pinned files straight after the completed-compaction notice, ahead of a waiting message, with no duplicate", async () => {
    const sessionManager = SessionManager.inMemory();
    const { agent, requests } = agentWith([checkpoint(1_000)]);
    const noticeResult = appendCompactionStatusToLiveSession({
      sessionManager,
      agent,
      operationId: "cmp-order-1",
      state: "completed",
      loadedTools: ["journal"],
    });
    expect(noticeResult.ok).toBe(true);

    attachPinnedFiles(agent, { prepared: V2() });
    attachTrailingModelContext(agent, {
      runId: "after-compact-run",
      trailingModelContext: "[Active surfaces: web chat]",
    });

    const warn = vi.fn();
    const persisted = persistPostCompactionPinnedFiles({
      agentId: "main",
      prepared: V2(),
      sessionKey: "agent:main:aa:test",
      sessionManager,
      agent,
      warn,
    });
    expect(persisted).toBe(true);
    expect(warn).not.toHaveBeenCalled();

    // Waiting message arrives right after compaction.
    await agent.prompt("Waiting message from teammate.");

    const first = requests[0];
    const noticeIndex = first.findIndex((msg) => JSON.stringify(msg).includes("was compacted once, here"));
    const pinsIndex = first.findIndex(isPinnedFilesMessage);
    const waitingIndex = first.findIndex((msg) => JSON.stringify(msg).includes("Waiting message from teammate."));
    const trailingIndex = first.findIndex(isAgentTurnContextMessage);

    expect(noticeIndex).toBeGreaterThanOrEqual(0);
    expect(pinsIndex).toBe(noticeIndex + 1);
    expect(waitingIndex).toBe(pinsIndex + 1);
    expect(trailingIndex).toBe(waitingIndex + 1);
    expect(copiesIn(first)).toHaveLength(1);
    expect(copiesIn(requests.at(-1) ?? [])).toHaveLength(1);

    // Durable transcript order matches: completed notice, then pinned-files.
    const transcriptTypes = sessionManager
      .getEntries()
      .filter((entry) => entry.type === "message")
      .map((entry) => (entry.message as { playerOneSystem?: { type?: string } }).playerOneSystem?.type);
    expect(transcriptTypes).toEqual(["compaction", "pinned-files"]);
  });

  it("stamps strictly after compactionSummary.timestamp so a same-millisecond write never duplicates", async () => {
    const sessionManager = SessionManager.inMemory();
    const futureTs = Date.now() + 5_000;
    const { agent, requests } = agentWith([checkpoint(futureTs)]);
    attachPinnedFiles(agent, { prepared: V1() });

    expect(
      persistPostCompactionPinnedFiles({
        agentId: "main",
        prepared: V1(),
        sessionManager,
        agent,
        warn: vi.fn(),
      }),
    ).toBe(true);

    await agent.prompt("Next turn.");
    expect(copiesIn(requests[0])).toHaveLength(1);
    const pinnedMsg = requests[0].find(isPinnedFilesMessage) as { timestamp?: number } | undefined;
    expect(pinnedMsg?.timestamp).toBeGreaterThan(futureTs);
  });

  it("marks the post-compaction copy as replacing an older copy kept in the retained trail", async () => {
    const sessionManager = SessionManager.inMemory();
    const kept = { ...buildPinnedFilesEntry(BOTH_TEXT), timestamp: 200 } as AgentMessage;
    const { agent, requests } = agentWith([checkpoint(1_000), kept]);
    attachPinnedFiles(agent, { prepared: V1() });

    expect(
      persistPostCompactionPinnedFiles({
        agentId: "main",
        prepared: V1(),
        sessionManager,
        agent,
        warn: vi.fn(),
      }),
    ).toBe(true);

    await agent.prompt("Waiting message.");
    const first = requests[0];
    const waitingIndex = first.findIndex((msg) => JSON.stringify(msg).includes("Waiting message."));
    const olderPinsIndex = first.findIndex(isPinnedFilesMessage);
    const freshPinsIndex = first.findLastIndex(isPinnedFilesMessage);
    expect(freshPinsIndex).toBeGreaterThan(olderPinsIndex);
    expect(freshPinsIndex).toBeLessThan(waitingIndex);
    expect(JSON.stringify(first[freshPinsIndex])).toContain("replaces every earlier copy");
    expect(copiesIn(first)).toHaveLength(2);
  });

  it("does nothing at session start (no compaction yet), on a subsequent turn, or for Engram", () => {
    const sessionManager = SessionManager.inMemory();
    const warn = vi.fn();

    // Session start: no compactionSummary in view -> stays on attachPinnedFiles after first message.
    const start = agentWith([]);
    expect(
      persistPostCompactionPinnedFiles({
        agentId: "main",
        prepared: V1(),
        sessionManager,
        agent: start.agent,
        warn,
      }),
    ).toBe(false);
    expect(start.agent.state.messages).toHaveLength(0);

    // Already delivered after compaction: no-op.
    const alreadyDone = agentWith([
      checkpoint(1_000),
      { ...buildPinnedFilesEntry(DIRECTIVE_V1), timestamp: 1_500 } as AgentMessage,
    ]);
    expect(
      persistPostCompactionPinnedFiles({
        agentId: "main",
        prepared: V1(),
        sessionManager,
        agent: alreadyDone.agent,
        warn,
      }),
    ).toBe(false);
    expect(copiesIn(alreadyDone.agent.state.messages)).toHaveLength(1);

    // Engram: prompt-isolated, writes nothing.
    const engram = agentWith([checkpoint(1_000)]);
    expect(
      persistPostCompactionPinnedFiles({
        agentId: "engram",
        prepared: V1(),
        sessionManager,
        agent: engram.agent,
        warn,
      }),
    ).toBe(false);
    expect(copiesIn(engram.agent.state.messages)).toHaveLength(0);
  });
});
