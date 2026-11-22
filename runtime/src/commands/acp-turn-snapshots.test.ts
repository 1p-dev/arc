import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { harnessTurnSnapshots } from "./acp-turn-snapshots.js";
import { createAcpTurnTranscriptWriter } from "./acp-turn-writer.js";

/**
 * Frank, 22 Nov 2026: "i dont see the squiggly lines in the chat that show the effort/model changes like i do on our
 * chats". A harness turn records the model and effort it ran on when they changed, in the records Arc's own runner
 * writes, so the chat draws the same divider, once per change, whichever way it was made.
 */

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

const model = (provider: string, modelId: string) => ({
  type: "custom",
  customType: "model-snapshot",
  data: { provider, modelId },
});
const effort = (thinkingLevel: string) => ({
  type: "custom",
  customType: "thinking-snapshot",
  data: { thinkingLevel },
});

describe("what a harness turn records before its first reply", () => {
  it("is the model and effort, model first, when the transcript has recorded neither", () => {
    expect(harnessTurnSnapshots([], { provider: "anthropic", model: "model-a", effort: "high" }, 5)).toEqual([
      { customType: "model-snapshot", data: { timestamp: 5, provider: "anthropic", modelId: "model-a" } },
      { customType: "thinking-snapshot", data: { timestamp: 5, thinkingLevel: "high" } },
    ]);
  });

  it("is nothing when both are what the transcript last recorded, a native record included", () => {
    const entries = [
      model("anthropic", "model-b"),
      { type: "model_change", provider: "anthropic", modelId: "model-a" },
      effort("high"),
    ];
    expect(harnessTurnSnapshots(entries, { provider: "anthropic", model: "model-a", effort: "high" })).toEqual([]);
  });

  it("is only what changed, and says when an agent chose the model", () => {
    const entries = [model("anthropic", "model-a"), effort("high")];
    expect(harnessTurnSnapshots(entries, { provider: "anthropic", model: "model-a", effort: "low" }, 1)).toEqual([
      { customType: "thinking-snapshot", data: { timestamp: 1, thinkingLevel: "low" } },
    ]);
    expect(
      harnessTurnSnapshots(
        entries,
        { provider: "anthropic", model: "model-b", effort: "high", initiatedBy: "agent" },
        1,
      ),
    ).toEqual([
      {
        customType: "model-snapshot",
        data: { timestamp: 1, provider: "anthropic", modelId: "model-b", initiatedBy: "agent" },
      },
    ]);
  });

  it("records no effort for a turn that ran at none", () => {
    expect(harnessTurnSnapshots([model("anthropic", "model-a")], { provider: "anthropic", model: "model-a" })).toEqual(
      [],
    );
  });
});

describe("a harness chat's transcript across turns", () => {
  async function turns(
    settings: Array<{ provider: string; model: string; effort?: string }>,
  ): Promise<Array<Record<string, unknown>>> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-turn-snapshots-"));
    dirs.push(dir);
    for (const [index, turn] of settings.entries()) {
      const writer = createAcpTurnTranscriptWriter({
        runId: `run-${index}`,
        live: false,
        sessionId: "s1",
        sessionKey: "agent:claude:acp:w1",
        sessionEntry: { sessionId: "s1", updatedAt: 1 },
        storePath: path.join(dir, "sessions.json"),
        sessionAgentId: "claude",
        sessionCwd: dir,
        userText: `message ${index}`,
        turnModel: async () => turn,
      });
      await writer.start();
      writer.onEvent({ type: "text_delta", text: `reply ${index}`, stream: "output" });
      await writer.settle({ interrupted: false });
    }
    const files = (await fs.readdir(dir, { recursive: true })).filter((name) => String(name).endsWith(".jsonl"));
    const text = (await Promise.all(files.map((name) => fs.readFile(path.join(dir, String(name)), "utf8")))).join("\n");
    return text
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.type === "custom");
  }

  it("writes one record for each change, whichever way it was made, and none for a turn that changed nothing", async () => {
    const records = await turns([
      { provider: "anthropic", model: "model-a", effort: "high" },
      { provider: "anthropic", model: "model-a", effort: "high" },
      { provider: "anthropic", model: "model-a", effort: "low" },
      { provider: "anthropic", model: "model-b", effort: "low" },
    ]);
    expect(records.map((entry) => [entry.customType, entry.data])).toEqual([
      ["model-snapshot", expect.objectContaining({ provider: "anthropic", modelId: "model-a" })],
      ["thinking-snapshot", expect.objectContaining({ thinkingLevel: "high" })],
      ["thinking-snapshot", expect.objectContaining({ thinkingLevel: "low" })],
      ["model-snapshot", expect.objectContaining({ provider: "anthropic", modelId: "model-b" })],
    ]);
  });
});
