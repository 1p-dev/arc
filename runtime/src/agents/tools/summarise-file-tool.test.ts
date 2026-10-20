import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerAgentProtectedPath } from "../../infra/agent-protected-path.js";
import type { PluginRuntime } from "../../plugins/runtime/types.js";
import type { SandboxBackendCommandParams, SandboxBackendCommandResult } from "../sandbox/backend.js";
import { inMemorySandboxBridge } from "../sandbox/in-memory-fs-bridge.test-helpers.js";
import {
  SANDBOX_CONVERSION_SCRIPT,
  SANDBOXED_CONVERSION_REFUSED,
  UNREADABLE_REGISTRY_CONVERSION_REFUSED,
} from "./summarise-file-sandbox-conversion.js";
import { createSandboxConversionGate } from "./summarise-file-sandbox-gate.js";
import { __testing, createSummariseFileTool, SUMMARISE_FILE_CHUNK_BYTES } from "./summarise-file-tool.js";

const principal = vi.hoisted(() => ({ jailed: new Set<string>(), unknown: new Set<string>() }));
vi.mock("../policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readAgentJailStatus: (agentId: string | null | undefined) =>
    principal.jailed.has(agentId ?? "") ? "jailed" : principal.unknown.has(agentId ?? "") ? "unknown" : "not_jailed",
}));

const temporaryDirectories: string[] = [];

async function workspace(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "summarise-file-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  principal.jailed.clear();
  principal.unknown.clear();
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

describe("summarise_file", () => {
  it("tells agents to pass document paths directly for disk-backed conversion", () => {
    const tool = createSummariseFileTool({
      agentId: "main",
      sessionKey: "agent:main:test",
      workspaceDir: "/workspace",
    });

    expect(tool.description).toContain("Pass the original file path directly");
    expect(tool.description).toContain("temporary on-disk Markdown file");
    expect(tool.description).toContain("read in bounded chunks");
  });

  it("previews a text file without loading it into an agent turn", async () => {
    const root = await workspace();
    await fs.writeFile(path.join(root, "large.txt"), "a".repeat(SUMMARISE_FILE_CHUNK_BYTES * 2 + 17));
    const tool = createSummariseFileTool({
      agentId: "main",
      sessionKey: "agent:main:test",
      workspaceDir: root,
    });

    const result = await tool.execute("preview", { path: "large.txt" });

    expect(result.details).toMatchObject({
      status: "ready",
      format: "text",
      chunkBytes: SUMMARISE_FILE_CHUNK_BYTES,
      totalChunks: 3,
      maxSummariesPerCall: 5,
    });
  });

  it("loads and summarises each bounded chunk through the shared prepared-task service", async () => {
    const root = await workspace();
    await fs.writeFile(
      path.join(root, "large.txt"),
      "a".repeat(SUMMARISE_FILE_CHUNK_BYTES) + "b".repeat(SUMMARISE_FILE_CHUNK_BYTES) + "c".repeat(20),
    );

    let currentChunk = 0;
    const rawChunkSizes: number[] = [];
    const run = vi.fn(async (params: Parameters<PluginRuntime["preparedAgentTask"]["run"]>[0]) => {
      const match = params.prompt.match(/Summarise source chunk (\d+) of/);
      if (match) {
        currentChunk = Number(match[1]);
        const attachment = params.attachments?.[0];
        const raw = attachment?.text ?? (await attachment?.loadText?.()) ?? "";
        rawChunkSizes.push(Buffer.byteLength(raw, "utf8"));
      }
      await params.prepareResult?.({
        taskId: params.taskId ?? `task-${currentChunk}`,
        text: `# SUMMARY OF CHUNK ${currentChunk}\nSummary ${currentChunk}`,
      });
      return {
        taskId: params.taskId ?? `task-${currentChunk}`,
        hiddenSessionKey: `agent:passthrough:prepared-task:${currentChunk}`,
        status: "complete" as const,
      };
    });
    const runtime = {
      preparedAgentTask: {
        run,
        start: vi.fn(),
      },
    } as unknown as Pick<PluginRuntime, "preparedAgentTask">;
    const tool = createSummariseFileTool(
      {
        agentId: "main",
        sessionKey: "agent:main:test",
        workspaceDir: root,
        modelProvider: "anthropic",
        modelId: "claude-turn",
      },
      { runtime, randomId: () => "fixed" },
    );

    const result = await tool.execute("start", { path: "large.txt", limit: 2 });

    expect(result.details).toMatchObject({
      status: "accepted",
      totalChunks: 3,
      selectedChunks: [1, 2],
      preparedTasks: [
        {
          chunk: 1,
          taskId: "fixed-1",
          hiddenSessionKey: "agent:passthrough:prepared-task:fixed-1",
        },
        {
          chunk: 2,
          taskId: "fixed-2",
          hiddenSessionKey: "agent:passthrough:prepared-task:fixed-2",
        },
      ],
      nextChunk: 3,
      message: expect.stringContaining("start the summary again from scratch"),
    });
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    expect(run).toHaveBeenCalledTimes(2);
    expect(rawChunkSizes).toEqual([SUMMARISE_FILE_CHUNK_BYTES, SUMMARISE_FILE_CHUNK_BYTES]);
    expect(run.mock.calls[0]?.[0]).toMatchObject({
      targetSessionKey: "agent:main:test",
      sourceTool: "summarise_file",
      agentId: "passthrough",
      // Its own scope, which the router's need table gives the cheap model, on the calling chat's account.
      routingScope: "summarise-file",
      routingAccount: { provider: "anthropic", model: "claude-turn" },
    });
  });

  it("samples lazy chunks evenly and labels the selection as partial", () => {
    expect(__testing.selectChunks({ total: 100, limit: 5, startChunk: 1, lazy: true })).toEqual([1, 26, 51, 75, 100]);
  });

  it("rejects image and executable-like files", async () => {
    const root = await workspace();
    await fs.writeFile(path.join(root, "photo.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xdb]));
    const tool = createSummariseFileTool({
      agentId: "main",
      sessionKey: "agent:main:test",
      workspaceDir: root,
    });

    await expect(tool.execute("preview", { path: "photo.jpg" })).rejects.toThrow("file_format_not_llm_readable:.jpg");
  });

  it("refuses a gateway store the workspace contains, as the read tool does", async () => {
    const root = await workspace();
    const store = path.join(root, "gateway-state", "devices");
    await fs.mkdir(store, { recursive: true });
    await fs.writeFile(path.join(store, "paired.json"), "device tokens");
    await fs.writeFile(path.join(root, "notes.txt"), "plain notes");
    const unregister = registerAgentProtectedPath({ path: store, kind: "tree", label: "device pairing store" });
    try {
      const tool = createSummariseFileTool({
        agentId: "main",
        sessionKey: "agent:main:test",
        workspaceDir: root,
      });

      await expect(tool.execute("preview", { path: "gateway-state/devices/paired.json" })).rejects.toThrow(
        "Agent read blocked",
      );
      expect((await tool.execute("preview", { path: "notes.txt" })).details).toMatchObject({ status: "ready" });
    } finally {
      unregister();
    }
  });

  it.each(["docx", "xlsx"])("streams a %s document through extraction before counting chunks", async (extension) => {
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

    const result = await tool.execute("preview", { path: `report.${extension}` });

    expect(convertDocument).toHaveBeenCalledTimes(1);
    expect(result.details).toMatchObject({
      status: "ready",
      format: "document",
      extractedFrom: extension,
      totalChunks: 2,
    });
  });

  it("falls back to pdftotext when the MarkItDown runtime is unavailable", async () => {
    const root = await workspace();
    await fs.writeFile(path.join(root, "report.pdf"), Buffer.alloc(1_000, 7));
    const runDocumentCommand = vi.fn(async (command: string, args: readonly string[]) => {
      if (command === "markitdown") {
        throw Object.assign(new Error("spawn markitdown ENOENT"), { code: "ENOENT" });
      }
      await fs.writeFile(args.at(-1)!, "fallback PDF text");
    });
    const tool = createSummariseFileTool(
      {
        agentId: "main",
        sessionKey: "agent:main:test",
        workspaceDir: root,
      },
      { runDocumentCommand },
    );

    const result = await tool.execute("preview", { path: "report.pdf" });

    expect(runDocumentCommand.mock.calls.map(([command]) => command)).toEqual(["markitdown", "pdftotext"]);
    expect(runDocumentCommand.mock.calls[1]?.[1]?.[0]).toBe("-layout");
    expect(result.details).toMatchObject({
      status: "ready",
      format: "document",
      extractedFrom: "pdf",
      extractedBytes: 17,
      totalChunks: 1,
    });
  });

  it("reports both missing PDF extraction runtimes", async () => {
    const root = await workspace();
    await fs.writeFile(path.join(root, "report.pdf"), Buffer.alloc(1_000, 7));
    const runDocumentCommand = vi.fn(async (command: string) => {
      throw Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT" });
    });
    const tool = createSummariseFileTool(
      {
        agentId: "main",
        sessionKey: "agent:main:test",
        workspaceDir: root,
      },
      { runDocumentCommand },
    );

    await expect(tool.execute("preview", { path: "report.pdf" })).rejects.toThrow(
      "document_extraction_runtime_unavailable:markitdown,pdftotext",
    );
  });
});

function sandboxAnswers(result: Partial<SandboxBackendCommandResult>) {
  return vi.fn(
    async (_command: SandboxBackendCommandParams): Promise<SandboxBackendCommandResult> => ({
      code: 0,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      ...result,
    }),
  );
}

// Public sandbox audit 2026-10-19, item A5: a sandboxed agent's documents are a
// stranger's, and a converter run on them on the host runs as the gateway user.
describe("summarise_file never converts a sandboxed agent's document on the host", () => {
  it("converts it inside the agent's sandbox and keeps only the Markdown on the host", async () => {
    principal.jailed.add("support");
    const markdown = "# Brochure\n" + "Opening hours and prices.\n".repeat(2_000);
    const runCommand = sandboxAnswers({ stdout: Buffer.from(markdown) });
    const hostCommand = vi.fn(async () => {});
    const tool = createSummariseFileTool(
      {
        agentId: "support",
        sessionKey: "agent:support:visitor",
        sandbox: {
          root: "/host/agents/support",
          bridge: inMemorySandboxBridge({ "inbox/brochure.pdf": Buffer.from("%PDF-1.7 crafted") }),
          runCommand,
        },
      },
      { runDocumentCommand: hostCommand },
    );

    const result = await tool.execute("preview", { path: "inbox/brochure.pdf" });

    expect(hostCommand).not.toHaveBeenCalled();
    expect(runCommand).toHaveBeenCalledTimes(1);
    const command = runCommand.mock.calls[0][0];
    expect(command.script).toBe(SANDBOX_CONVERSION_SCRIPT);
    expect(command.args?.slice(0, 3)).toEqual(["/jail/workspace/inbox/brochure.pdf", "/jail/workspace", "pdf"]);
    expect(result.details).toMatchObject({
      status: "ready",
      format: "document",
      extractedFrom: "pdf",
      extractedBytes: Buffer.byteLength(markdown),
      totalChunks: 2,
    });
  });

  it("does not fall back to the host when the sandbox cannot convert it", async () => {
    principal.jailed.add("support");
    const runCommand = sandboxAnswers({ code: 1, stderr: Buffer.from("converter crashed") });
    const hostCommand = vi.fn(async () => {});
    const tool = createSummariseFileTool(
      {
        agentId: "support",
        sessionKey: "agent:support:visitor",
        sandbox: {
          root: "/host/agents/support",
          bridge: inMemorySandboxBridge({ "price-list.docx": Buffer.from("PK crafted") }),
          runCommand,
        },
      },
      { runDocumentCommand: hostCommand },
    );

    await expect(tool.execute("preview", { path: "price-list.docx" })).rejects.toThrow(
      "document_extraction_failed:converter crashed",
    );
    expect(hostCommand).not.toHaveBeenCalled();
  });

  it("refuses it when the run has no sandbox to convert in", async () => {
    principal.jailed.add("support");
    const root = await workspace();
    await fs.writeFile(path.join(root, "upload.docx"), Buffer.from("PK crafted"));
    const hostCommand = vi.fn(async () => {});
    const tool = createSummariseFileTool(
      { agentId: "support", sessionKey: "agent:support:visitor", workspaceDir: root },
      { runDocumentCommand: hostCommand },
    );

    await expect(tool.execute("preview", { path: "upload.docx" })).rejects.toThrow(SANDBOXED_CONVERSION_REFUSED);
    expect(hostCommand).not.toHaveBeenCalled();
  });

  it("refuses it when the sandbox offers no way to run a command in it", async () => {
    principal.jailed.add("support");
    const hostConvert = vi.fn(async () => {});
    const tool = createSummariseFileTool(
      {
        agentId: "support",
        sessionKey: "agent:support:visitor",
        sandbox: {
          root: "/host/agents/support",
          bridge: inMemorySandboxBridge({ "slides.pptx": Buffer.from("PK crafted") }),
        },
      },
      { convertDocument: hostConvert },
    );

    await expect(tool.execute("preview", { path: "slides.pptx" })).rejects.toThrow(SANDBOXED_CONVERSION_REFUSED);
    expect(hostConvert).not.toHaveBeenCalled();
  });

  it("decides on the run's own agent too, not only the session key's", async () => {
    principal.jailed.add("support");
    const root = await workspace();
    await fs.writeFile(path.join(root, "upload.pdf"), Buffer.from("%PDF crafted"));
    const hostCommand = vi.fn(async () => {});
    const tool = createSummariseFileTool(
      { agentId: "main", runAgentId: "support", sessionKey: "agent:main:main", workspaceDir: root },
      { runDocumentCommand: hostCommand },
    );

    await expect(tool.execute("preview", { path: "upload.pdf" })).rejects.toThrow(SANDBOXED_CONVERSION_REFUSED);
    expect(hostCommand).not.toHaveBeenCalled();
  });

  it("treats a run with no agent to ask about as sandboxed", async () => {
    const runCommand = sandboxAnswers({ stdout: Buffer.from("# Notes") });
    const hostConvert = vi.fn(async () => {});
    const tool = createSummariseFileTool(
      {
        sessionKey: "agent:support:visitor",
        sandbox: {
          root: "/host/agents/support",
          bridge: inMemorySandboxBridge({ "notes.docx": Buffer.from("PK") }),
          runCommand,
        },
      },
      { convertDocument: hostConvert },
    );

    await tool.execute("preview", { path: "notes.docx" });

    expect(runCommand).toHaveBeenCalledTimes(1);
    expect(hostConvert).not.toHaveBeenCalled();
  });

  it("refuses with the registry as the reason when it cannot be read", async () => {
    principal.unknown.add("main");
    const root = await workspace();
    await fs.writeFile(path.join(root, "report.pdf"), Buffer.from("%PDF"));
    const hostCommand = vi.fn(async () => {});
    const tool = createSummariseFileTool(
      { agentId: "main", sessionKey: "agent:main:main", workspaceDir: root },
      { runDocumentCommand: hostCommand },
    );

    await expect(tool.execute("preview", { path: "report.pdf" })).rejects.toThrow(
      UNREADABLE_REGISTRY_CONVERSION_REFUSED,
    );
    expect(hostCommand).not.toHaveBeenCalled();
  });

  it("still converts on the host, as before, for an agent that is not sandboxed", async () => {
    const runCommand = sandboxAnswers({ stdout: Buffer.from("unused") });
    const hostConvert = vi.fn(async (_inputPath: string, outputPath: string) => {
      await fs.writeFile(outputPath, "host text");
    });
    const tool = createSummariseFileTool(
      {
        agentId: "coder",
        sessionKey: "agent:coder:main",
        sandbox: {
          root: "/host/agents/coder",
          bridge: inMemorySandboxBridge({ "spec.pdf": Buffer.from("%PDF") }),
          runCommand,
        },
      },
      { convertDocument: hostConvert },
    );

    const result = await tool.execute("preview", { path: "spec.pdf" });

    expect(hostConvert).toHaveBeenCalledTimes(1);
    expect(runCommand).not.toHaveBeenCalled();
    expect(result.details).toMatchObject({ status: "ready", format: "document", extractedBytes: 9 });
  });

  it("converts a document once for the probe and the summary that follows it", async () => {
    principal.jailed.add("support");
    const runCommand = sandboxAnswers({ stdout: Buffer.from("# Brochure\nOpening hours.") });
    const runtime = {
      preparedAgentTask: {
        run: vi.fn(async () => ({ taskId: "t", hiddenSessionKey: "agent:passthrough:t", status: "complete" as const })),
        start: vi.fn(),
      },
    } as unknown as Pick<PluginRuntime, "preparedAgentTask">;
    const tool = createSummariseFileTool(
      {
        agentId: "support",
        sessionKey: "agent:support:visitor",
        sandbox: {
          root: "/host/agents/support",
          bridge: inMemorySandboxBridge({ "brochure.pdf": Buffer.from("%PDF") }),
          runCommand,
        },
      },
      { runtime, conversionGate: createSandboxConversionGate() },
    );

    await tool.execute("probe", { path: "brochure.pdf" });
    await tool.execute("summarise", { path: "brochure.pdf", limit: 1 });

    expect(runCommand).toHaveBeenCalledTimes(1);
  });

  it("runs one of an agent's conversions at a time, however many chats ask at once", async () => {
    principal.jailed.add("support");
    let running = 0;
    let mostAtOnce = 0;
    const runCommand = vi.fn(async (): Promise<SandboxBackendCommandResult> => {
      running += 1;
      mostAtOnce = Math.max(mostAtOnce, running);
      await new Promise((resolve) => setTimeout(resolve, 20));
      running -= 1;
      return { code: 0, stdout: Buffer.from("# Text"), stderr: Buffer.alloc(0) };
    });
    const files = Object.fromEntries(["a.pdf", "b.pdf", "c.pdf"].map((name) => [name, Buffer.from(`%PDF ${name}`)]));
    const tool = createSummariseFileTool(
      {
        agentId: "support",
        sessionKey: "agent:support:visitor",
        sandbox: { root: "/host/agents/support", bridge: inMemorySandboxBridge(files), runCommand },
      },
      { conversionGate: createSandboxConversionGate() },
    );

    await Promise.all(Object.keys(files).map((name) => tool.execute(name, { path: name })));

    expect(runCommand).toHaveBeenCalledTimes(3);
    expect(mostAtOnce).toBe(1);
  });
});
