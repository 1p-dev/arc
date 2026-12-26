import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const gatewayMocks = vi.hoisted(() => ({
  callGatewayTool: vi.fn(),
  readGatewayCallOptions: vi.fn(() => ({})),
}));

const nodeUtilsMocks = vi.hoisted(() => ({
  resolveNodeId: vi.fn(async () => "pc-1"),
  resolveNode: vi.fn(
    async (): Promise<{ nodeId: string; commands?: string[]; caps?: string[]; platform?: string }> => ({
      nodeId: "pc-1",
      commands: [],
    }),
  ),
  listNodes: vi.fn(async () => [] as Array<{ nodeId: string; commands?: string[]; platform?: string }>),
  resolveNodeIdFromList: vi.fn(() => "pc-1"),
}));

vi.mock("./gateway.js", () => ({
  callGatewayTool: gatewayMocks.callGatewayTool,
  readGatewayCallOptions: gatewayMocks.readGatewayCallOptions,
}));

vi.mock("./nodes-utils.js", () => ({
  resolveNodeId: nodeUtilsMocks.resolveNodeId,
  resolveNode: nodeUtilsMocks.resolveNode,
  listNodes: nodeUtilsMocks.listNodes,
  resolveNodeIdFromList: nodeUtilsMocks.resolveNodeIdFromList,
}));

// Nothing in `nodes-files.ts` is doubled: the parsing, the table, the refusal
// sentences and the file a large read lands in are the real ones, so this suite
// proves the wiring against the same code the agent runs.
const { createNodesTool, nodesCallCanonicalPath } = await import("./nodes-tool.js");
const { FS_READ_INLINE_CHARS } = await import("./nodes-files.js");
const { extractToolResultMediaPaths } = await import("../pi-embedded-subscribe.tools.js");

/**
 * Where a read that landed in a file put it, checked as the agent and the reply see it: the result names the path for
 * the agent and marks nothing as media, so the file never rides the next reply to the person by itself (A-1125-50: a
 * 3.2 MB binary reached the operator's chat on mai).
 */
function savedPath(result: unknown): string {
  const details = (result as { details?: { localPath?: string; media?: unknown } }).details;
  const filePath = details?.localPath ?? "";
  const texts = ((result as { content?: unknown[] }).content ?? []).map(
    (part) => (part as { text?: string }).text ?? "",
  );
  expect(texts.at(-1)).toBe(
    `Saved at ${filePath}. To show it to the person, send it with the message tool or put MEDIA:${filePath} in your reply.`,
  );
  expect(details).not.toHaveProperty("media");
  expect(extractToolResultMediaPaths(result)).toEqual([]);
  return filePath;
}

const FILES_COMMANDS = ["fs.list", "fs.stat", "fs.read", "fs.write"];

function sidekickPc(caps: string[] = ["sidekick.mode:control", "sidekick.tool:files", "sidekick.files:rw:Documents"]) {
  return {
    nodeId: "pc-1",
    displayName: "WORKSTATION1",
    connected: true,
    commands: FILES_COMMANDS,
    caps,
  };
}

/** Answer each verb from one map, so a test says only what it cares about. */
function answerWith(payloads: Record<string, unknown>) {
  gatewayMocks.callGatewayTool.mockImplementation(async (_method: string, _opts: unknown, args: unknown) => {
    const command = (args as { command?: string } | undefined)?.command ?? "";
    if (!(command in payloads)) {
      throw new Error(`unexpected command ${command}`);
    }
    return { payload: payloads[command] };
  });
}

/**
 * A file on the computer, answered as Sidekick answers `fs.read` (core/crates/fs): the bytes from `offset`, at most
 * `maxBytes` (1 MiB when none is named), as text when they read as text, with the file's size and whether it stopped early.
 */
function fileOnComputer(filePath: string, bytes: Buffer) {
  gatewayMocks.callGatewayTool.mockImplementation(async (_method: string, _opts: unknown, args: unknown) => {
    const { command, params } = args as { command?: string; params?: { offset?: number; maxBytes?: number } };
    if (command !== "fs.read") {
      throw new Error(`unexpected command ${command}`);
    }
    const offset = params?.offset ?? 0;
    const page = bytes.subarray(offset, offset + (params?.maxBytes ?? 1024 * 1024));
    let text: string | undefined;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(page);
    } catch {
      text = undefined;
    }
    return {
      payload: {
        path: filePath,
        encoding: text === undefined ? "base64" : "utf8",
        content: text ?? page.toString("base64"),
        size: bytes.length,
        truncated: offset + page.length < bytes.length,
      },
    };
  });
}

function readCalls(): Array<{ offset?: number; maxBytes?: number }> {
  return gatewayMocks.callGatewayTool.mock.calls
    .map((args) => args[2] as { command?: string; params?: { offset?: number; maxBytes?: number } })
    .filter((args) => args.command === "fs.read")
    .map((args) => ({ offset: args.params?.offset, maxBytes: args.params?.maxBytes }));
}

/** Bytes no page of which reads as text. */
function binary(length: number): Buffer {
  const out = Buffer.alloc(length);
  for (let i = 0; i < length; i++) {
    out[i] = i % 2 === 0 ? 0xff : i % 251;
  }
  return out;
}

function invokedWith(command: string): Record<string, unknown> | undefined {
  const call = gatewayMocks.callGatewayTool.mock.calls.find(
    (args) => (args[2] as { command?: string } | undefined)?.command === command,
  );
  return call?.[2] as Record<string, unknown> | undefined;
}

describe("createNodesTool Sidekick file actions", () => {
  beforeEach(() => {
    gatewayMocks.callGatewayTool.mockReset();
    gatewayMocks.readGatewayCallOptions.mockReset();
    gatewayMocks.readGatewayCallOptions.mockReturnValue({});
    nodeUtilsMocks.listNodes.mockReset();
    nodeUtilsMocks.listNodes.mockResolvedValue([sidekickPc()]);
    nodeUtilsMocks.resolveNode.mockReset();
    nodeUtilsMocks.resolveNode.mockResolvedValue({ nodeId: "pc-1", commands: FILES_COMMANDS });
  });

  it("lists a folder as a table, folders first", async () => {
    answerWith({
      "fs.list": {
        root: "Documents",
        path: "/Users/operator/Documents",
        entries: [
          { name: "march.pdf", kind: "file", size: 48_213 },
          { name: "invoices", kind: "dir" },
        ],
      },
    });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", {
      action: "fs_list",
      path: "/Users/operator/Documents",
      depth: 2,
      includeHidden: true,
    });

    expect(invokedWith("fs.list")).toMatchObject({
      nodeId: "pc-1",
      params: { path: "/Users/operator/Documents", depth: 2, includeHidden: true },
    });
    expect(result?.content).toEqual([
      {
        type: "text",
        text: [
          "/Users/operator/Documents (in Documents): 2 entries.",
          "",
          "name       kind  size",
          "invoices   dir",
          "march.pdf  file  48,213",
        ].join("\n"),
      },
    ]);
  });

  // The companion now sends the grant as `{label, access}` on every fs success.
  // The bare label above is the older spelling, and both have to reach the same
  // line: a listing that dropped the root stops saying which grant it is in.
  it("says the grant and what was granted on it, when the root arrives as an object", async () => {
    answerWith({
      "fs.list": {
        root: { label: "Documents", access: "rw" },
        path: "/Users/operator/Documents",
        entries: [{ name: "invoices", kind: "dir" }],
      },
    });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", { action: "fs_list", path: "/Users/operator/Documents" });

    const text = result?.content?.[0];
    expect(text && "text" in text ? text.text : "").toContain(
      "/Users/operator/Documents (in Documents (rw)): 1 entry.",
    );
  });

  it("stats one path and reads a short file straight into the result", async () => {
    answerWith({
      "fs.stat": { path: "/Users/operator/Documents/notes.txt", kind: "file", size: 5, readOnly: true },
      "fs.read": { path: "/Users/operator/Documents/notes.txt", encoding: "utf8", content: "hello", size: 5 },
    });
    const tool = createNodesTool();

    const stat = await tool.execute("call-1", { action: "fs_stat", path: "/Users/operator/Documents/notes.txt" });
    expect(stat?.content).toEqual([
      { type: "text", text: "/Users/operator/Documents/notes.txt: file, 5 bytes, read-only." },
    ]);

    const read = await tool.execute("call-2", {
      action: "fs_read",
      path: "/Users/operator/Documents/notes.txt",
      offset: 0,
      maxBytes: 4096,
    });
    expect(invokedWith("fs.read")).toMatchObject({
      params: { path: "/Users/operator/Documents/notes.txt", offset: 0, maxBytes: 4096 },
    });
    expect(read?.content).toEqual([{ type: "text", text: "hello" }]);
    expect(read?.details).toMatchObject({ encoding: "utf8", bytes: 5 });
  });

  it("writes a file and says how many bytes landed", async () => {
    answerWith({ "fs.write": { path: "/Users/operator/Documents/notes.txt", bytesWritten: 11 } });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", {
      action: "fs_write",
      path: "/Users/operator/Documents/notes.txt",
      content: "hello world",
      append: true,
      createDirs: true,
    });

    expect(invokedWith("fs.write")).toMatchObject({
      params: {
        path: "/Users/operator/Documents/notes.txt",
        content: "hello world",
        encoding: "utf8",
        append: true,
        createDirs: true,
      },
    });
    expect(result?.content).toEqual([
      { type: "text", text: "Appended 11 bytes to /Users/operator/Documents/notes.txt." },
    ]);
  });

  it("puts a long text file on disk and keeps a readable head in the transcript", async () => {
    const content = "x".repeat(FS_READ_INLINE_CHARS + 500);
    answerWith({
      "fs.read": {
        path: "/Users/operator/Documents/big.csv",
        encoding: "utf8",
        content,
        size: 4_000_000,
        truncated: true,
      },
    });
    const tool = createNodesTool();

    // A page the model chose is read as asked, in one call.
    const result = await tool.execute("call-1", {
      action: "fs_read",
      path: "/Users/operator/Documents/big.csv",
      maxBytes: 20_500,
    });

    const texts = (result?.content ?? []).map((part) => (part as { text?: string }).text ?? "");
    expect(texts[0]).toBe("Read 20,500 of 4,000,000 bytes of text from /Users/operator/Documents/big.csv.");
    expect(texts[1]).toHaveLength(FS_READ_INLINE_CHARS);
    expect(texts[2]).toContain("file truncated: showing first 20,000 of 20,500 chars");
    expect(texts[2]).toContain("so read on with offset=20500");
    const filePath = savedPath(result);
    expect(readFileSync(filePath, "utf8")).toHaveLength(content.length);
  });

  // A-1125-38 (Frank's PC, 25 Nov 2026): a 1.2 MB PDF came back as its first megabyte, said only in passing.
  it("reads a whole file past the computer's 1 MiB a call by itself, and says nothing is cut", async () => {
    const pdf = binary(1_258_291);
    fileOnComputer("/Users/operator/Documents/report.pdf", pdf);
    const tool = createNodesTool();

    const result = await tool.execute("call-1", { action: "fs_read", path: "/Users/operator/Documents/report.pdf" });

    expect(readCalls()).toEqual([{}, { offset: 1_048_576, maxBytes: 1_048_576 }]);
    const texts = (result?.content ?? []).map((part) => (part as { text?: string }).text ?? "");
    expect(texts[0]).toBe("Read 1,258,291 bytes of binary from /Users/operator/Documents/report.pdf.");
    expect(texts.some((text) => text.includes("Cut short"))).toBe(false);
    const filePath = savedPath(result);
    expect(readFileSync(filePath).equals(pdf)).toBe(true);
    expect(result?.details).not.toHaveProperty("nextOffset");
  });

  it("stops a whole read at 8 MiB and says plainly how much is left and where it starts", async () => {
    const big = binary(9 * 1024 * 1024);
    fileOnComputer("/Users/operator/Documents/video.mov", big);
    const tool = createNodesTool();

    const result = await tool.execute("call-1", { action: "fs_read", path: "/Users/operator/Documents/video.mov" });

    expect(readCalls()).toHaveLength(8);
    const texts = (result?.content ?? []).map((part) => (part as { text?: string }).text ?? "");
    expect(texts[0]).toBe("Read 8,388,608 of 9,437,184 bytes of binary from /Users/operator/Documents/video.mov.");
    expect(texts[1]).toBe(
      "Cut short: this read holds 8,388,608 of 9,437,184 bytes, and the other 1,048,576 bytes start at offset=8388608. " +
        "Read on with fs_read offset=8388608 (one call answers at most 8,388,608 bytes, set with maxBytes).",
    );
    const filePath = savedPath(result);
    expect(readFileSync(filePath).equals(big.subarray(0, 8 * 1024 * 1024))).toBe(true);
    expect(result?.details).toMatchObject({ bytes: 8_388_608, size: 9_437_184, nextOffset: 8_388_608 });
  });

  it("reads a page the model chose as asked, and counts the rest from the file's start", async () => {
    fileOnComputer("/Users/operator/Documents/report.pdf", binary(1_000));
    const tool = createNodesTool();

    const result = await tool.execute("call-1", {
      action: "fs_read",
      path: "/Users/operator/Documents/report.pdf",
      offset: 100,
      maxBytes: 50,
    });

    expect(readCalls()).toEqual([{ offset: 100, maxBytes: 50 }]);
    const texts = (result?.content ?? []).map((part) => (part as { text?: string }).text ?? "");
    expect(texts[1]).toContain(
      "this read holds 50 of 1,000 bytes from byte 100, and the other 850 bytes start at offset=150.",
    );
    expect(texts[1]).toContain("fs_read offset=150");
  });

  it("reads a whole text file past 1 MiB by itself, as one text", async () => {
    // A three-byte character sits across the 1 MiB line, so the second page starts inside it.
    const text = `${"a".repeat(1024 * 1024 - 1)}€${"b".repeat(5_000)}`;
    fileOnComputer("/Users/operator/Documents/notes.md", Buffer.from(text, "utf8"));
    const tool = createNodesTool();

    const result = await tool.execute("call-1", { action: "fs_read", path: "/Users/operator/Documents/notes.md" });

    const texts = (result?.content ?? []).map((part) => (part as { text?: string }).text ?? "");
    expect(texts[0]).toBe(
      `Read ${Buffer.byteLength(text).toLocaleString("en-US")} bytes of text from /Users/operator/Documents/notes.md.`,
    );
    const filePath = savedPath(result);
    expect(readFileSync(filePath, "utf8")).toBe(text);
  });

  it("never puts binary content in the transcript", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d]).toString("base64");
    answerWith({
      "fs.read": { path: "/Users/operator/Documents/logo.png", encoding: "base64", content: png, size: 5 },
    });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", { action: "fs_read", path: "/Users/operator/Documents/logo.png" });

    const texts = (result?.content ?? []).map((part) => (part as { text?: string }).text ?? "");
    expect(texts[0]).toBe("Read 5 bytes of binary from /Users/operator/Documents/logo.png.");
    expect(texts).toHaveLength(2);
    expect(texts.some((text) => text.includes(png))).toBe(false);
    const filePath = savedPath(result);
    expect(filePath.endsWith(".png")).toBe(true);
    expect([...readFileSync(filePath)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d]);
  });

  it("names the granted folders when a path falls outside them", async () => {
    nodeUtilsMocks.listNodes.mockResolvedValue([
      sidekickPc([
        "sidekick.mode:control",
        "sidekick.tool:files",
        "sidekick.files:rw:Documents",
        "sidekick.files:r:Projects",
      ]),
    ]);
    answerWith({ "fs.list": { ok: false, error: { code: "SIDEKICK_FS_OUTSIDE_ROOTS" } } });
    const tool = createNodesTool();

    await expect(tool.execute("call-1", { action: "fs_list", path: "/etc" })).rejects.toThrow(
      "that path is outside the folders the user granted (Documents rw, Projects r); ask the user to add it on the connection page",
    );
  });

  it("refuses a path outside the folders in Linux words for a node that declares linux, on both paths", async () => {
    // The payload path (the node answers `ok: false`) and the thrown path (the
    // gateway flattens the refusal into an error) both carry the node's platform.
    nodeUtilsMocks.listNodes.mockResolvedValue([{ ...sidekickPc(), platform: "linux" }]);
    const expected =
      'that path is outside the folders the user granted (Documents rw); ask whoever administers this computer to grant a folder with a [[folder]] entry in /etc/sidekick/access.toml (a path and an access of "r" or "rw"), or to set Full access with "sudo sidekick access full"';

    answerWith({ "fs.list": { ok: false, error: { code: "SIDEKICK_FS_OUTSIDE_ROOTS" } } });
    await expect(createNodesTool().execute("call-1", { action: "fs_list", path: "/etc" })).rejects.toThrow(expected);

    gatewayMocks.callGatewayTool.mockReset();
    gatewayMocks.callGatewayTool.mockRejectedValue(new Error("node.invoke failed: SIDEKICK_FS_OUTSIDE_ROOTS"));
    await expect(createNodesTool().execute("call-2", { action: "fs_list", path: "/etc" })).rejects.toThrow(expected);
  });

  it("describes where folders are granted on both a desktop and Linux, so the shared text is neutral", () => {
    const description = createNodesTool().description ?? "";
    expect(description).toContain("(the connection page on a desktop, /etc/sidekick/access.toml on Linux)");
  });

  it("keeps the connection page words for a macOS node", async () => {
    nodeUtilsMocks.listNodes.mockResolvedValue([{ ...sidekickPc(), platform: "darwin" }]);
    answerWith({ "fs.list": { ok: false, error: { code: "SIDEKICK_FS_OUTSIDE_ROOTS" } } });
    await expect(createNodesTool().execute("call-1", { action: "fs_list", path: "/etc" })).rejects.toThrow(
      "that path is outside the folders the user granted (Documents rw); ask the user to add it on the connection page",
    );
  });

  it("says everything rw, not none advertised, for a computer in Full access", async () => {
    // Full access advertises `sidekick.files.all:rw` and no folder token at all,
    // so reading only the grants left this refusal telling somebody to add a
    // folder on a connection page that shows no list to add it to
    // (private-repo/1p/plans/sidekick/sections/05-full-access.md, settled 2026-09-17).
    nodeUtilsMocks.listNodes.mockResolvedValue([sidekickPc(["sidekick.mode:full-access", "sidekick.files.all:rw"])]);
    answerWith({ "fs.list": { ok: false, error: { code: "SIDEKICK_FS_OUTSIDE_ROOTS" } } });
    const tool = createNodesTool();

    await expect(tool.execute("call-1", { action: "fs_list", path: "/etc" })).rejects.toThrow(
      "that path is outside the folders the user granted (everything rw); ask the user to add it on the connection page",
    );
  });

  it("asks for the grant to change rather than for a shell, on a read-only root", async () => {
    answerWith({ "fs.write": { ok: false, error: { code: "SIDEKICK_FS_READ_ONLY", details: { root: "Projects" } } } });
    const tool = createNodesTool();

    await expect(
      tool.execute("call-1", { action: "fs_write", path: "/Users/operator/Projects/a.txt", content: "hi" }),
    ).rejects.toThrow("Projects is read-only; ask the user to change the grant");
  });

  it("asks for Files to be ticked when the box, not the mode, is what refused", async () => {
    answerWith({ "fs.read": { ok: false, error: { code: "SIDEKICK_TOOL_NOT_GRANTED", details: { tool: "files" } } } });
    const tool = createNodesTool();

    await expect(
      tool.execute("call-1", { action: "fs_read", path: "/Users/operator/Documents/a.txt" }),
    ).rejects.toThrow(
      "Sidekick on this computer does not have Files ticked; ask the user to tick Files on the connection page, do not retry",
    );
  });

  it("asks only for Observe only when a read is refused by the mode", async () => {
    // Reading a granted folder is one of the options Observe only shows, so a
    // refused read never sends its owner to Change things.
    nodeUtilsMocks.listNodes.mockResolvedValue([sidekickPc(["sidekick.mode:off"])]);
    answerWith({ "fs.read": { ok: false, error: { code: "SIDEKICK_MODE_REFUSED" } } });
    const tool = createNodesTool();

    await expect(
      tool.execute("call-1", { action: "fs_read", path: "/Users/operator/Documents/a.txt" }),
    ).rejects.toThrow(
      "the user's Sidekick is in Off; this needs Observe only or higher; ask the user to raise it, do not retry",
    );
  });

  it("asks for Change things when a WRITE is refused by the mode", async () => {
    // Every grant is read-only while Observe only is chosen, whatever the
    // person set on the folder, so a write is the one Files verb that needs the
    // higher mode.
    nodeUtilsMocks.listNodes.mockResolvedValue([sidekickPc(["sidekick.mode:observe", "sidekick.tool:files"])]);
    answerWith({ "fs.write": { ok: false, error: { code: "SIDEKICK_MODE_REFUSED" } } });
    const tool = createNodesTool();

    await expect(
      tool.execute("call-1", { action: "fs_write", path: "/Users/operator/Documents/a.txt", content: "hi" }),
    ).rejects.toThrow(
      "the user's Sidekick is in Observe only; this needs Change things or higher; ask the user to raise it, do not retry",
    );
  });

  it("reads a files refusal out of a thrown gateway error too", async () => {
    gatewayMocks.callGatewayTool.mockRejectedValue(new Error("node.invoke failed: SIDEKICK_FS_TOO_LARGE"));
    const tool = createNodesTool();

    await expect(
      tool.execute("call-1", { action: "fs_read", path: "/Users/operator/Documents/big.csv" }),
    ).rejects.toThrow("read a smaller range with offset/maxBytes");
  });

  it("says so when the computer is too old to serve files, and never invokes it", async () => {
    nodeUtilsMocks.resolveNode.mockResolvedValueOnce({ nodeId: "pc-1", commands: ["screen.capture", "windows.list"] });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", { action: "fs_list", node: "pc-1", path: "/Users/operator/Documents" });

    expect(result?.content).toEqual([
      {
        type: "text",
        text: "this computer does not offer reading and writing files; it may be an older Sidekick or a headless node",
      },
    ]);
    expect(gatewayMocks.callGatewayTool).not.toHaveBeenCalled();
  });

  it("refuses a relative path before it costs a call on somebody's computer", async () => {
    const tool = createNodesTool();

    await expect(tool.execute("call-1", { action: "fs_read", path: "Documents/march.pdf" })).rejects.toThrow(
      /relative and the computer has no working directory/,
    );
    expect(gatewayMocks.callGatewayTool).not.toHaveBeenCalled();
  });

  it("refuses to guess which computer to write to", async () => {
    nodeUtilsMocks.listNodes.mockResolvedValue([
      sidekickPc(),
      { ...sidekickPc(), nodeId: "mac-1", displayName: "Ada's Mac" },
    ]);
    const tool = createNodesTool();

    await expect(
      tool.execute("call-1", { action: "fs_write", path: "/Users/operator/Documents/a.txt", content: "hi" }),
    ).rejects.toThrow(/2 computers can run fs\.write \(WORKSTATION1, Ada's Mac\); pass node/);
  });

  it("resolves canonical paths via fs.stat for file looks and returns undefined on failure or other actions", async () => {
    nodeUtilsMocks.listNodes.mockResolvedValue([sidekickPc()]);
    nodeUtilsMocks.resolveNode.mockResolvedValue(sidekickPc());
    gatewayMocks.callGatewayTool.mockResolvedValueOnce({
      payload: { path: "/Users/operator/.ssh/id_ed25519", kind: "file", size: 120 },
    });

    const resolved = await nodesCallCanonicalPath({
      action: "fs_read",
      node: "WORKSTATION1",
      path: "/Users/operator/Documents/link.txt",
    });
    expect(resolved).toBe("/Users/operator/.ssh/id_ed25519");
    expect(gatewayMocks.callGatewayTool).toHaveBeenCalledWith(
      "node.invoke",
      {},
      expect.objectContaining({
        nodeId: "pc-1",
        command: "fs.stat",
        params: { path: "/Users/operator/Documents/link.txt" },
      }),
    );

    gatewayMocks.callGatewayTool.mockRejectedValueOnce(new Error("offline"));
    expect(
      await nodesCallCanonicalPath({
        action: "fs_read",
        node: "WORKSTATION1",
        path: "/Users/operator/Documents/a.txt",
      }),
    ).toBeUndefined();
    expect(await nodesCallCanonicalPath({ action: "screen_capture", node: "WORKSTATION1" })).toBeUndefined();
  });
});
