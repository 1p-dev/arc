import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAcpTurnTranscriptWriter } from "./acp-turn-writer.js";

/**
 * A harness turn's rows on disk are masked of every stored secret and the session's own credentials, read when the
 * turn starts (security review of lane J, H1): its steps, and a message another session sent it, such as a peer's in a
 * turn the harness started on its own. The operator's own words are written as they typed them.
 */

const STORED = "plainStoredSecretNoShape0123456789"; // secret-scan-ok: a fixture, stored nowhere
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function writeTurn(userText: string, inter: boolean): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-turn-writer-"));
  dirs.push(dir);
  const writer = createAcpTurnTranscriptWriter({
    runId: "run-1",
    live: false,
    sessionId: "s1",
    sessionKey: "agent:claude:acp:w1",
    sessionEntry: { sessionId: "s1", updatedAt: 1 },
    storePath: path.join(dir, "sessions.json"),
    sessionAgentId: "claude",
    sessionCwd: dir,
    userText,
    ...(inter ? { inputProvenance: { kind: "inter_session" as const, sourceTool: "harness-peer" } } : {}),
    secretValues: async () => [STORED],
  });
  await writer.start();
  writer.onEvent({
    type: "tool_call",
    text: "Run (completed)",
    title: `cat "$P1_KEY_FILE_DB"; echo ${STORED}`,
    kind: "execute",
    status: "completed",
    toolCallId: "t1",
    input: `{"command":"echo ${STORED}"}`,
    output: STORED,
  });
  await writer.settle({ interrupted: false });
  const files = (await fs.readdir(dir, { recursive: true })).filter((name) => String(name).endsWith(".jsonl"));
  const texts = await Promise.all(files.map((name) => fs.readFile(path.join(dir, String(name)), "utf8")));
  return texts.join("\n");
}

describe("a harness turn's rows on disk", () => {
  it("mask a step's title, input and output, and a message from another session, of the stored values", async () => {
    const written = await writeTurn(`Use ${STORED} for the database.`, true);
    expect(written).toContain("[masked]");
    expect(written).toContain("for the database.");
    expect(written).not.toContain(STORED);
  });

  it("keep the operator's own words as they typed them", async () => {
    const written = await writeTurn(`Use ${STORED} for the database.`, false);
    expect(written).toContain(`Use ${STORED} for the database.`);
    expect(written.split(STORED)).toHaveLength(2);
  });
});
