import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginRuntime } from "../../plugins/runtime/types.js";
import {
  __testing,
  createSummariseFileTool,
  SUMMARISE_FILE_CHUNK_BYTES,
} from "./summarise-file-tool.js";

const temporaryDirectories: string[] = [];

async function workspace(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "summarise-file-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

describe("summarise_file", () => {
  it("previews a text file without loading it into an agent turn", async () => {
    const root = await workspace();
    await fs.writeFile(
      path.join(root, "large.txt"),
      "a".repeat(SUMMARISE_FILE_CHUNK_BYTES * 2 + 17),
    );
    const tool = createSummariseFileTool({
      agentId: "main",
      sessionKey: "agent:main:test",
      workspaceDir: root,
    });

    const result = await tool.execute!("preview", { path: "large.txt" });

    expect(result.details).toMatchObject({
      status: "ready",
      format: "text",
      chunkBytes: SUMMARISE_FILE_CHUNK_BYTES,
      totalChunks: 3,
      maxSummariesPerCall: 5,
    });
  });

  it("runs a bounded batch through one resumed passthrough session and injects each summary", async () => {
    const root = await workspace();
    await fs.writeFile(
      path.join(root, "large.txt"),
      "a".repeat(SUMMARISE_FILE_CHUNK_BYTES) +
        "b".repeat(SUMMARISE_FILE_CHUNK_BYTES) +
        "c".repeat(20),
    );

    let currentChunk = 0;
    const rawChunkSizes: number[] = [];
    const run = vi.fn(async (params: Parameters<PluginRuntime["subagent"]["run"]>[0]) => {
      const match = params.message.match(/Summarise source chunk (\d+) of/);
      if (match) {
        currentChunk = Number(match[1]);
        const raw = params.message.match(
          /<UNTRUSTED_SOURCE_CHUNK>\n([\s\S]*?)\n<\/UNTRUSTED_SOURCE_CHUNK>/,
        )?.[1];
        rawChunkSizes.push(Buffer.byteLength(raw ?? "", "utf8"));
      }
      return { runId: `run-${currentChunk}` };
    });
    const deliver = vi.fn(
      async (_params: Parameters<PluginRuntime["sessionInput"]["deliver"]>[0]) => ({
        deliveryId: `delivery-${currentChunk}`,
        status: "queued" as const,
      }),
    );
    const deleteSession = vi.fn(async () => {});
    const runtime = {
      subagent: {
        run,
        waitForRun: vi.fn(async () => ({ status: "ok" as const })),
        getSessionMessages: vi.fn(async () => ({
          messages: [
            {
              role: "assistant",
              content: [
                {
                  type: "text",
                  text: `# SUMMARY OF CHUNK ${currentChunk}\nSummary ${currentChunk}`,
                },
              ],
            },
          ],
        })),
        deleteSession,
      },
      sessionInput: { deliver },
    } as unknown as Pick<PluginRuntime, "sessionInput" | "subagent">;
    const tool = createSummariseFileTool(
      {
        agentId: "main",
        sessionKey: "agent:main:test",
        workspaceDir: root,
      },
      { runtime, randomId: () => "fixed" },
    );

    const result = await tool.execute!("start", { path: "large.txt", limit: 2 });

    expect(result.details).toMatchObject({
      status: "accepted",
      totalChunks: 3,
      selectedChunks: [1, 2],
      nextChunk: 3,
    });
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(deleteSession).toHaveBeenCalledTimes(1));
    expect(run).toHaveBeenCalledTimes(2);
    expect(new Set(run.mock.calls.map(([params]) => params.sessionKey)).size).toBe(1);
    expect(rawChunkSizes).toEqual([SUMMARISE_FILE_CHUNK_BYTES, SUMMARISE_FILE_CHUNK_BYTES]);
    expect(deliver.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: "agent:main:test",
      input: {
        kind: "user",
        inputProvenance: {
          kind: "inter_session",
          sourceTool: "summarise_file",
        },
      },
    });
  });

  it("samples lazy chunks evenly and labels the selection as partial", () => {
    expect(__testing.selectChunks({ total: 100, limit: 5, startChunk: 1, lazy: true })).toEqual([
      1, 26, 51, 75, 100,
    ]);
  });

  it("rejects image and executable-like files", async () => {
    const root = await workspace();
    await fs.writeFile(path.join(root, "photo.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xdb]));
    const tool = createSummariseFileTool({
      agentId: "main",
      sessionKey: "agent:main:test",
      workspaceDir: root,
    });

    await expect(tool.execute!("preview", { path: "photo.jpg" })).rejects.toThrow(
      "file_format_not_llm_readable:.jpg",
    );
  });

  it.each(["docx", "xlsx"])(
    "streams a %s document through extraction before counting chunks",
    async (extension) => {
      const root = await workspace();
      await fs.writeFile(path.join(root, `report.${extension}`), Buffer.alloc(100_000, 7));
      const convertDocument = vi.fn(async (_inputPath: string, outputPath: string) => {
        await fs.writeFile(outputPath, "document text\n".repeat(4_000));
      });
      const tool = createSummariseFileTool(
        {
          agentId: "main",
          sessionKey: "agent:main:test",
          workspaceDir: root,
        },
        { convertDocument },
      );

      const result = await tool.execute!("preview", { path: `report.${extension}` });

      expect(convertDocument).toHaveBeenCalledTimes(1);
      expect(result.details).toMatchObject({
        status: "ready",
        format: "document",
        extractedFrom: extension,
        totalChunks: 2,
      });
    },
  );
});
