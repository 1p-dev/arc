import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appendInjectedUserMessageToTranscript } from "../../gateway/server-methods/chat-transcript-inject.js";
import { persistFailedUserTurn } from "./failed-turn-persistence.js";

describe("persistFailedUserTurn", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });

  it("writes an idempotent user turn into a new or empty transcript", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "easy-failed-turn-"));
    tempDirs.push(dir);
    const sessionFile = path.join(dir, "session.jsonl");
    await fs.writeFile(sessionFile, "", "utf8");

    const params = {
      sessionFile,
      sessionId: "session-1",
      sessionKey: "agent:main:main",
      sessionAgentId: "main",
      message: "What happened?",
      images: [{ type: "image" as const, data: "aW1hZ2U=", mimeType: "image/png" }],
      inputProvenance: { kind: "external_user" as const, sourceChannel: "webchat" },
      idempotencyKey: "run-1",
    };

    const first = await persistFailedUserTurn(params);
    const second = await persistFailedUserTurn(params);
    const systemEntry = appendInjectedUserMessageToTranscript({
      transcriptPath: sessionFile,
      message: "[system] The agent run failed. No detailed error was captured.",
      provenance: { kind: "internal_system" },
      system: { type: "run-incomplete", severity: "warn", data: { runId: "run-1" } },
      idempotencyKey: "run-1:system-error",
    });
    const entries = (await fs.readFile(sessionFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const messages = entries.filter((entry) => entry.type === "message") as Array<{
      id: string;
      message: {
        role: string;
        content: unknown;
        provenance?: { kind?: string };
        idempotencyKey?: string;
        openclawSystem?: Record<string, unknown>;
      };
    }>;

    expect(first.alreadyPersisted).toBe(false);
    expect(second).toEqual({ messageId: first.messageId, alreadyPersisted: true });
    expect(systemEntry).toMatchObject({ ok: true, messageId: expect.any(String) });
    expect(messages).toHaveLength(2);
    expect(messages[0]?.message).toMatchObject({
      role: "user",
      provenance: { kind: "external_user", sourceChannel: "webchat" },
      idempotencyKey: "run-1",
      content: [
        { type: "text", text: "What happened?" },
        { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
      ],
    });
    expect(messages[1]?.message).toMatchObject({
      role: "user",
      provenance: { kind: "internal_system" },
      idempotencyKey: "run-1:system-error",
      openclawSystem: {
        type: "run-incomplete",
        severity: "warn",
        data: { runId: "run-1" },
      },
    });
  });

  it("re-proves the generation under the transcript lock before recreating a reset file", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "easy-failed-turn-reset-"));
    tempDirs.push(dir);
    const sessionFile = path.join(dir, "generation-a.jsonl");
    const archivedFile = path.join(dir, "generation-a.archived.jsonl");
    const replacementFile = path.join(dir, "generation-b.jsonl");
    await fs.writeFile(sessionFile, '{"type":"session","id":"generation-a"}\n', "utf8");
    await fs.writeFile(replacementFile, '{"type":"session","id":"generation-b"}\n', "utf8");
    const beforeTranscriptWrite = vi.fn(async () => {
      await fs.rename(sessionFile, archivedFile);
      throw new Error("session generation changed to generation-b");
    });

    await expect(
      persistFailedUserTurn({
        sessionFile,
        sessionId: "generation-a",
        sessionKey: "agent:passthrough:openai:reset",
        sessionAgentId: "passthrough",
        message: "must remain absent",
        idempotencyKey: "run-reset",
        beforeTranscriptWrite,
      }),
    ).rejects.toThrow("session generation changed");

    expect(beforeTranscriptWrite).toHaveBeenCalledOnce();
    await expect(fs.stat(sessionFile)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(archivedFile, "utf8")).not.toContain("must remain absent");
    expect(await fs.readFile(replacementFile, "utf8")).toBe(
      '{"type":"session","id":"generation-b"}\n',
    );
  });
});
