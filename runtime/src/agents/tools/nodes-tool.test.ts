import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const gatewayMocks = vi.hoisted(() => ({
  callGatewayTool: vi.fn(),
  readGatewayCallOptions: vi.fn(() => ({})),
}));

const nodeUtilsMocks = vi.hoisted(() => ({
  resolveNodeId: vi.fn(async () => "node-1"),
  resolveNode: vi.fn(
    async (): Promise<{ nodeId: string; remoteIp?: string; commands?: string[]; caps?: string[] }> => ({
      nodeId: "node-1",
      remoteIp: "127.0.0.1",
    }),
  ),
  listNodes: vi.fn(async () => [] as Array<{ nodeId: string; commands?: string[] }>),
  resolveNodeIdFromList: vi.fn(() => "node-1"),
}));

const nodesCameraMocks = vi.hoisted(() => ({
  cameraTempPath: vi.fn(({ facing }: { facing?: string }) =>
    facing ? `/tmp/camera-${facing}.jpg` : "/tmp/camera.jpg",
  ),
  parseCameraClipPayload: vi.fn(),
  parseCameraSnapPayload: vi.fn(() => ({
    base64: "ZmFrZQ==",
    format: "jpg",
    width: 800,
    height: 600,
  })),
  writeCameraClipPayloadToFile: vi.fn(),
  writeCameraPayloadToFile: vi.fn(async () => undefined),
  writeBase64ToFile: vi.fn(async (filePath: string) => ({ path: filePath, bytes: 4 })),
}));

const screenCaptureMocks = vi.hoisted(() => ({
  screenCaptureTempPath: vi.fn(() => "/tmp/player-one-screen-capture-1.png"),
  writeScreenCapturePayloadToFile: vi.fn(async (filePath: string) => ({ path: filePath, bytes: 70 })),
}));

const screenMocks = vi.hoisted(() => ({
  parseScreenRecordPayload: vi.fn(() => ({
    base64: "ZmFrZQ==",
    format: "mp4",
    durationMs: 300_000,
    fps: 10,
    screenIndex: 0,
    hasAudio: true,
  })),
  screenRecordTempPath: vi.fn(() => "/tmp/screen-record.mp4"),
  writeScreenRecordToFile: vi.fn(async () => ({ path: "/tmp/screen-record.mp4" })),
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

vi.mock("../../cli/nodes-camera.js", () => ({
  cameraTempPath: nodesCameraMocks.cameraTempPath,
  parseCameraClipPayload: nodesCameraMocks.parseCameraClipPayload,
  parseCameraSnapPayload: nodesCameraMocks.parseCameraSnapPayload,
  writeCameraClipPayloadToFile: nodesCameraMocks.writeCameraClipPayloadToFile,
  writeCameraPayloadToFile: nodesCameraMocks.writeCameraPayloadToFile,
  writeBase64ToFile: nodesCameraMocks.writeBase64ToFile,
}));

// Only the two file-system calls are doubled: the parsing, the compact views
// and the refusal wording are the real ones, so this suite tests the wiring
// against the same code the agent runs.
vi.mock("./nodes-screen-capture.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./nodes-screen-capture.js")>()),
  screenCaptureTempPath: screenCaptureMocks.screenCaptureTempPath,
  writeScreenCapturePayloadToFile: screenCaptureMocks.writeScreenCapturePayloadToFile,
}));

vi.mock("../../cli/nodes-screen.js", () => ({
  parseScreenRecordPayload: screenMocks.parseScreenRecordPayload,
  screenRecordTempPath: screenMocks.screenRecordTempPath,
  writeScreenRecordToFile: screenMocks.writeScreenRecordToFile,
}));

import { extractToolResultMediaPaths, filterToolResultMediaUrls } from "../pi-embedded-subscribe.tools.js";
import { createNodesTool } from "./nodes-tool.js";

describe("createNodesTool screen_record duration guardrails", () => {
  beforeEach(() => {
    gatewayMocks.callGatewayTool.mockReset();
    gatewayMocks.readGatewayCallOptions.mockReset();
    gatewayMocks.readGatewayCallOptions.mockReturnValue({});
    nodeUtilsMocks.resolveNodeId.mockClear();
    nodeUtilsMocks.resolveNode.mockClear();
    screenMocks.parseScreenRecordPayload.mockClear();
    screenMocks.writeScreenRecordToFile.mockClear();
    nodesCameraMocks.cameraTempPath.mockClear();
    nodesCameraMocks.parseCameraSnapPayload.mockClear();
    nodesCameraMocks.writeCameraPayloadToFile.mockClear();
  });

  it("marks nodes as owner-only", () => {
    const tool = createNodesTool();
    expect(tool.ownerOnly).toBe(true);
  });

  it("caps durationMs schema at 300000", () => {
    const tool = createNodesTool();
    const schema = tool.parameters as {
      properties?: {
        durationMs?: {
          maximum?: number;
        };
      };
    };
    expect(schema.properties?.durationMs?.maximum).toBe(300_000);
  });

  it("clamps screen_record durationMs argument to 300000 before gateway invoke", async () => {
    gatewayMocks.callGatewayTool.mockResolvedValue({ payload: { ok: true } });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", {
      action: "screen_record",
      node: "macbook",
      durationMs: 900_000,
    });

    expect(gatewayMocks.callGatewayTool).toHaveBeenCalledWith(
      "node.invoke",
      {},
      expect.objectContaining({
        params: expect.objectContaining({
          durationMs: 300_000,
        }),
      }),
    );
    expect(result?.details).not.toHaveProperty("media");
    expect(filterToolResultMediaUrls("nodes", extractToolResultMediaPaths(result), result)).toEqual([]);
  });

  it("writes a recording to a path the agent names, but never over a gateway store", async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nodes-screen-record-")));
    const previous = {
      PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
      PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH,
    };
    const config = path.join(dir, "state", "1p.json");
    process.env.PLAYER_ONE_STATE_DIR = path.join(dir, "state");
    process.env.PLAYER_ONE_CONFIG_PATH = config;
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.writeFileSync(config, "{}");
    try {
      gatewayMocks.callGatewayTool.mockResolvedValue({ payload: { ok: true } });
      const tool = createNodesTool();

      await expect(
        tool.execute("call-1", { action: "screen_record", node: "macbook", outPath: config }),
      ).rejects.toThrow("protected gateway path");
      expect(fs.readFileSync(config, "utf8")).toBe("{}");
      expect(screenMocks.writeScreenRecordToFile).not.toHaveBeenCalled();

      const out = path.join(dir, "recordings", "demo.mp4");
      const result = await tool.execute("call-2", { action: "screen_record", node: "macbook", outPath: out });
      expect(result?.content).toEqual([{ type: "text", text: `FILE:${out}` }]);
      expect(fs.readFileSync(out, "utf8")).toBe("fake");
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("omits rawCommand when preparing wrapped argv execution", async () => {
    nodeUtilsMocks.listNodes.mockResolvedValue([
      {
        nodeId: "node-1",
        commands: ["system.run"],
      },
    ]);
    gatewayMocks.callGatewayTool.mockImplementation(async (_method, _opts, payload) => {
      if (payload?.command === "system.run.prepare") {
        return {
          payload: {
            plan: {
              argv: ["bash", "-lc", "echo hi"],
              cwd: null,
              commandText: 'bash -lc "echo hi"',
              commandPreview: "echo hi",
              agentId: null,
              sessionKey: null,
            },
          },
        };
      }
      if (payload?.command === "system.run") {
        return { payload: { ok: true } };
      }
      throw new Error(`unexpected command: ${String(payload?.command)}`);
    });
    const tool = createNodesTool();

    await tool.execute("call-1", {
      action: "run",
      node: "macbook",
      command: ["bash", "-lc", "echo hi"],
    });

    const prepareCall = gatewayMocks.callGatewayTool.mock.calls.find(
      (call) => call[2]?.command === "system.run.prepare",
    )?.[2];
    expect(prepareCall).toBeTruthy();
    expect(prepareCall?.params).toMatchObject({
      command: ["bash", "-lc", "echo hi"],
      agentId: "main",
    });
    expect(prepareCall?.params).not.toHaveProperty("rawCommand");
  });
  it("returns camera snaps in details.snaps without self-attaching details.media", async () => {
    gatewayMocks.callGatewayTool.mockResolvedValue({ payload: { ok: true } });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", {
      action: "camera_snap",
      node: "macbook",
      facing: "front",
    });

    expect(result?.details).toEqual({
      snaps: [
        {
          facing: "front",
          path: "/tmp/camera-front.jpg",
          width: 800,
          height: 600,
        },
      ],
    });
    expect(result?.content).toEqual([{ type: "text", text: "MEDIA:/tmp/camera-front.jpg" }]);
    expect(filterToolResultMediaUrls("nodes", extractToolResultMediaPaths(result), result)).toEqual([]);
  });

  it("returns latest photos via details.media.mediaUrls", async () => {
    gatewayMocks.callGatewayTool.mockResolvedValue({
      payload: {
        photos: [
          { base64: "ZmFrZQ==", format: "jpg", width: 800, height: 600, createdAt: "now" },
          { base64: "YmFy", format: "jpg", width: 1024, height: 768 },
        ],
      },
    });
    nodesCameraMocks.cameraTempPath.mockReturnValueOnce("/tmp/photo-1.jpg").mockReturnValueOnce("/tmp/photo-2.jpg");
    nodesCameraMocks.parseCameraSnapPayload
      .mockReturnValueOnce({
        base64: "ZmFrZQ==",
        format: "jpg",
        width: 800,
        height: 600,
      })
      .mockReturnValueOnce({
        base64: "YmFy",
        format: "jpg",
        width: 1024,
        height: 768,
      });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", {
      action: "photos_latest",
      node: "macbook",
    });

    expect(result?.details).toEqual({
      photos: [
        {
          index: 0,
          path: "/tmp/photo-1.jpg",
          width: 800,
          height: 600,
          createdAt: "now",
        },
        {
          index: 1,
          path: "/tmp/photo-2.jpg",
          width: 1024,
          height: 768,
        },
      ],
      media: {
        mediaUrls: ["/tmp/photo-1.jpg", "/tmp/photo-2.jpg"],
      },
    });
    expect(result?.content).toEqual([
      { type: "text", text: "MEDIA:/tmp/photo-1.jpg" },
      { type: "text", text: "MEDIA:/tmp/photo-2.jpg" },
    ]);
  });
});

// A real 1x1 PNG: the image block goes through sanitizeToolResultImages, which
// decodes it, so a placeholder string would be testing the wrong thing.
const ONE_PIXEL_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const CAPTURE_PAYLOAD = {
  format: "png",
  base64: ONE_PIXEL_PNG,
  width: 1920,
  height: 1080,
  scale: 2,
  target: { kind: "display", id: "1" },
  capturedAtMs: 1_757_000_000_000,
  downscaledFrom: { width: 3840, height: 2160 },
};

/** The line an older Sidekick's display capture gets, written by the tool from `downscaledFrom`. */
const DISPLAY_SCALE_NOTE =
  "Image 1920 x 1080 of display 1 (the whole display, 3840 x 2160 px); 1 image px = 2 display px across and 2 down. So display x = 0 + image x × 2 and display y = 0 + image y × 2.";

function sidekickPc(mode = "observe") {
  return {
    nodeId: "pc-1",
    displayName: "Frank's PC",
    connected: true,
    commands: ["screen.capture", "screen.displays", "windows.list"],
    caps: [`sidekick.mode:${mode}`],
  };
}

describe("createNodesTool Sidekick observe actions", () => {
  beforeEach(() => {
    gatewayMocks.callGatewayTool.mockReset();
    gatewayMocks.readGatewayCallOptions.mockReset();
    gatewayMocks.readGatewayCallOptions.mockReturnValue({});
    nodeUtilsMocks.listNodes.mockReset();
    nodeUtilsMocks.listNodes.mockResolvedValue([sidekickPc()]);
    nodeUtilsMocks.resolveNode.mockReset();
    nodeUtilsMocks.resolveNode.mockResolvedValue({ nodeId: "node-1", remoteIp: "127.0.0.1" });
    screenCaptureMocks.screenCaptureTempPath.mockClear();
    screenCaptureMocks.writeScreenCapturePayloadToFile.mockClear();
  });

  it("writes the PNG, reports MEDIA:<path> and shows the picture to a model that can see", async () => {
    gatewayMocks.callGatewayTool.mockResolvedValue({ payload: CAPTURE_PAYLOAD });
    const tool = createNodesTool({ modelHasVision: true });

    const result = await tool.execute("call-1", { action: "screen_capture", maxWidth: 1600 });

    expect(gatewayMocks.callGatewayTool).toHaveBeenCalledWith(
      "node.invoke",
      {},
      expect.objectContaining({
        nodeId: "pc-1",
        command: "screen.capture",
        params: expect.objectContaining({ maxWidth: 1600 }),
      }),
    );
    expect(screenCaptureMocks.writeScreenCapturePayloadToFile).toHaveBeenCalledWith(
      "/tmp/player-one-screen-capture-1.png",
      ONE_PIXEL_PNG,
    );
    expect(result?.content).toEqual([
      { type: "text", text: "Captured display 1 at 1920x1080, scale 2, downscaled from 3840x2160." },
      { type: "text", text: DISPLAY_SCALE_NOTE },
      { type: "text", text: "MEDIA:/tmp/player-one-screen-capture-1.png" },
      { type: "image", data: ONE_PIXEL_PNG, mimeType: "image/png" },
    ]);
    expect(result?.details).toEqual({
      path: "/tmp/player-one-screen-capture-1.png",
      width: 1920,
      height: 1080,
      scale: 2,
      target: { kind: "display", id: "1" },
      capturedAtMs: 1_757_000_000_000,
      downscaledFrom: { width: 3840, height: 2160 },
      format: "png",
    });
    expect(result?.details).not.toHaveProperty("media");
    expect(filterToolResultMediaUrls("nodes", extractToolResultMediaPaths(result), result)).toEqual([]);
  });

  it("still names the capture for a model with no vision, and sends it no image", async () => {
    gatewayMocks.callGatewayTool.mockResolvedValue({ payload: CAPTURE_PAYLOAD });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", { action: "screen_capture" });

    expect(result?.content).toEqual([
      { type: "text", text: "Captured display 1 at 1920x1080, scale 2, downscaled from 3840x2160." },
      { type: "text", text: DISPLAY_SCALE_NOTE },
      { type: "text", text: "MEDIA:/tmp/player-one-screen-capture-1.png" },
    ]);
  });

  it("routes a raw invoke of screen.capture down the media path instead of into the transcript", async () => {
    gatewayMocks.callGatewayTool.mockResolvedValue({ payload: CAPTURE_PAYLOAD });
    const tool = createNodesTool({ modelHasVision: false });

    const result = await tool.execute("call-1", {
      action: "invoke",
      invokeCommand: "screen.capture",
      invokeParamsJson: JSON.stringify({ display: "2", maxWidth: 1200 }),
    });

    expect(gatewayMocks.callGatewayTool).toHaveBeenCalledWith(
      "node.invoke",
      {},
      expect.objectContaining({
        command: "screen.capture",
        params: expect.objectContaining({ display: "2", maxWidth: 1200 }),
      }),
    );
    expect(screenCaptureMocks.writeScreenCapturePayloadToFile).toHaveBeenCalledOnce();
    const texts = (result?.content ?? []).map((block) => ("text" in block ? block.text : ""));
    expect(texts).toContain("MEDIA:/tmp/player-one-screen-capture-1.png");
    for (const text of texts) {
      expect(text).not.toContain(ONE_PIXEL_PNG);
    }
  });

  it("still blocks a raw invoke of the other media commands", async () => {
    const tool = createNodesTool();
    await expect(
      tool.execute("call-1", { action: "invoke", node: "macbook", invokeCommand: "camera.snap" }),
    ).rejects.toThrow(/use action="camera_snap"/);
  });

  it("finds a window by part of its title before capturing it", async () => {
    gatewayMocks.callGatewayTool.mockImplementation(async (_method, _opts, payload) => {
      if (payload?.command === "windows.list") {
        return {
          payload: {
            windows: [
              { id: 331942, title: "Invoices - Excel", process: "EXCEL.EXE", focused: true },
              { id: 44, title: "Inbox - Outlook", process: "OUTLOOK.EXE", focused: false },
            ],
          },
        };
      }
      return { payload: { ...CAPTURE_PAYLOAD, target: { kind: "window", id: 331942, title: "Invoices - Excel" } } };
    });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", { action: "screen_capture", window: "invoices" });

    expect(gatewayMocks.callGatewayTool).toHaveBeenCalledWith(
      "node.invoke",
      {},
      expect.objectContaining({
        command: "screen.capture",
        params: expect.objectContaining({ window: 331942 }),
      }),
    );
    expect(result?.content?.[0]).toEqual({
      type: "text",
      text: 'Captured window 331942 "Invoices - Excel" at 1920x1080, scale 2, downscaled from 3840x2160.',
    });
  });

  it("lists displays without their bounds", async () => {
    gatewayMocks.callGatewayTool.mockResolvedValue({
      payload: {
        displays: [
          { id: "1", name: "Built-in", bounds: { x: 0, y: 0, width: 3840, height: 2160 }, scale: 2, primary: true },
        ],
      },
    });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", { action: "displays" });

    expect(gatewayMocks.callGatewayTool).toHaveBeenCalledWith(
      "node.invoke",
      {},
      expect.objectContaining({ command: "screen.displays", nodeId: "pc-1" }),
    );
    expect(result?.details).toEqual({ displays: [{ id: "1", name: "Built-in", scale: 2, primary: true }] });
  });

  it("lists windows compactly, and keeps every field when verbose", async () => {
    const payload = {
      windows: [
        {
          id: 44,
          title: "Inbox - Outlook",
          process: "OUTLOOK.EXE",
          pid: 902,
          bounds: { x: 0, y: 0, width: 800, height: 600 },
          display: "1",
          focused: true,
        },
      ],
    };
    gatewayMocks.callGatewayTool.mockResolvedValue({ payload });
    const tool = createNodesTool();

    const compact = await tool.execute("call-1", { action: "windows" });
    expect(compact?.details).toEqual({
      windows: [{ id: "44", title: "Inbox - Outlook", process: "OUTLOOK.EXE", focused: true }],
    });

    const verbose = await tool.execute("call-2", { action: "windows", verbose: true });
    expect(verbose?.details).toEqual(payload);
  });

  it("turns a mode refusal in the payload into an instruction, naming the mode", async () => {
    nodeUtilsMocks.listNodes.mockResolvedValue([sidekickPc("off")]);
    gatewayMocks.callGatewayTool.mockResolvedValue({
      payload: { ok: false, error: { code: "SIDEKICK_MODE_REFUSED", message: "mode is Off" } },
    });
    const tool = createNodesTool();

    await expect(tool.execute("call-1", { action: "screen_capture" })).rejects.toThrow(
      "the user's Sidekick is in Off; this needs Observe only or higher; ask the user to raise it, do not retry",
    );
    expect(screenCaptureMocks.writeScreenCapturePayloadToFile).not.toHaveBeenCalled();
  });

  it("reads the same refusal out of a thrown gateway error", async () => {
    nodeUtilsMocks.listNodes.mockResolvedValue([sidekickPc("control")]);
    gatewayMocks.callGatewayTool.mockRejectedValue(new Error("node.invoke failed: SIDEKICK_MODE_REFUSED"));
    const tool = createNodesTool();

    await expect(tool.execute("call-1", { action: "displays" })).rejects.toThrow(
      "the user's Sidekick is in Change things; this needs Observe only or higher",
    );
  });

  it("says so when the computer never offered screen capture", async () => {
    nodeUtilsMocks.resolveNode.mockResolvedValueOnce({ nodeId: "pc-1", commands: ["shell.run"] });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", { action: "screen_capture", node: "pc-1" });

    expect(result?.content).toEqual([
      {
        type: "text",
        text: "this computer does not offer screen capture; it may be an older Sidekick or a headless node",
      },
    ]);
    expect(gatewayMocks.callGatewayTool).not.toHaveBeenCalled();
  });

  it("says so when the computer never offered screen recording, and never invokes it", async () => {
    nodeUtilsMocks.resolveNode.mockResolvedValueOnce({ nodeId: "pc-1", commands: ["screen.capture"] });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", { action: "screen_record", node: "pc-1" });

    expect(result?.content).toEqual([
      {
        type: "text",
        text: "this computer does not offer screen recording; it may be an older Sidekick or a headless node",
      },
    ]);
    expect(gatewayMocks.callGatewayTool).not.toHaveBeenCalled();
  });

  it("records the screen when the computer declares it, and names Change things in a mode refusal", async () => {
    nodeUtilsMocks.resolveNode.mockResolvedValue({
      nodeId: "pc-1",
      commands: ["screen.record"],
      caps: ["sidekick.mode:observe"],
    });
    gatewayMocks.callGatewayTool.mockResolvedValue({
      payload: { ok: false, error: { code: "SIDEKICK_MODE_REFUSED" } },
    });
    const tool = createNodesTool();

    await expect(tool.execute("call-1", { action: "screen_record", node: "pc-1" })).rejects.toThrow(
      "the user's Sidekick is in Observe only; this needs Change things or higher; ask the user to raise it, do not retry",
    );
    expect(gatewayMocks.callGatewayTool).toHaveBeenCalledWith(
      "node.invoke",
      {},
      expect.objectContaining({ command: "screen.record" }),
    );
  });

  it("refuses to guess which computer to photograph", async () => {
    nodeUtilsMocks.listNodes.mockResolvedValue([
      sidekickPc(),
      { ...sidekickPc(), nodeId: "mac-1", displayName: "Ada's Mac" },
    ]);
    const tool = createNodesTool();

    await expect(tool.execute("call-1", { action: "screen_capture" })).rejects.toThrow(
      /2 computers can run screen\.capture/,
    );
  });
});

describe("createNodesTool on a Sidekick phone", () => {
  beforeEach(() => {
    gatewayMocks.callGatewayTool.mockReset();
  });

  it("says who asks and why, and gives the person two minutes to decide", async () => {
    gatewayMocks.callGatewayTool.mockResolvedValue({ payload: { photos: [] } });
    const tool = createNodesTool({ agentSessionKey: "agent:main:main" });
    await tool.execute("call-1", { action: "photos_latest", node: "phone", reason: "To read the receipt" });
    const [method, opts, params] = gatewayMocks.callGatewayTool.mock.calls[0] as [
      string,
      { timeoutMs?: number },
      Record<string, unknown>,
    ];
    expect(method).toBe("node.invoke");
    expect(params.command).toBe("photos.latest");
    expect(params.timeoutMs).toBe(120_000);
    expect(opts.timeoutMs).toBe(125_000);
    expect(params.params).toMatchObject({
      limit: 1,
      reason: "To read the receipt",
      requestedBy: { agentId: "main" },
    });
  });

  it("asks the phone for one photo the person picks", async () => {
    gatewayMocks.callGatewayTool.mockResolvedValue({
      payload: { photos: [{ base64: "ZmFrZQ==", format: "jpeg", width: 800, height: 600 }] },
    });
    nodesCameraMocks.cameraTempPath.mockReturnValueOnce("/tmp/picked.jpg");
    const tool = createNodesTool();
    const result = await tool.execute("call-1", { action: "photos_pick", node: "phone" });
    const params = gatewayMocks.callGatewayTool.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(params.command).toBe("photos.pick");
    expect(params.timeoutMs).toBe(120_000);
    expect(result?.content).toEqual([{ type: "text", text: "MEDIA:/tmp/picked.jpg" }]);
  });

  it("reads the calendar's window and keeps a document the person picked as a file", async () => {
    gatewayMocks.callGatewayTool.mockResolvedValueOnce({ payload: { events: [{ title: "Stand-up" }] } });
    const tool = createNodesTool();
    const events = await tool.execute("call-1", {
      action: "calendar_events",
      node: "phone",
      startISO: "2026-12-01T00:00:00Z",
      endISO: "2026-12-02T00:00:00Z",
      limit: 5,
    });
    expect(gatewayMocks.callGatewayTool.mock.calls[0]?.[2]).toMatchObject({
      command: "calendar.events",
      params: { startISO: "2026-12-01T00:00:00Z", endISO: "2026-12-02T00:00:00Z", limit: 5 },
    });
    expect(JSON.stringify(events?.details)).toContain("Stand-up");

    gatewayMocks.callGatewayTool.mockResolvedValueOnce({
      payload: { documents: [{ name: "../notes.txt", mimeType: "text/plain", size: 5, base64: "aGVsbG8=" }] },
    });
    const picked = await tool.execute("call-2", { action: "documents_pick", node: "phone" });
    const details = picked?.details as { documents: Array<{ name: string; path: string; size: number }> };
    expect(details.documents[0]?.name).toBe("notes.txt");
    expect(details.documents[0]?.size).toBe(5);
    expect(fs.readFileSync(details.documents[0]?.path ?? "", "utf8")).toBe("hello");
    fs.rmSync(path.dirname(details.documents[0]?.path ?? ""), { recursive: true, force: true });
  });

  it("asks the person to take a new photo, and keeps it as a file", async () => {
    gatewayMocks.callGatewayTool.mockResolvedValue({
      payload: { photos: [{ base64: "ZmFrZQ==", format: "jpeg", width: 1600, height: 1200 }] },
    });
    nodesCameraMocks.cameraTempPath.mockReturnValueOnce("/tmp/taken.jpg");
    const tool = createNodesTool({ agentSessionKey: "agent:main:chat-7" });
    const result = await tool.execute("call-1", {
      action: "camera_take",
      node: "phone",
      facing: "back",
      reason: "To see the meter",
    });
    const params = gatewayMocks.callGatewayTool.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(params.command).toBe("camera.take");
    expect(params.timeoutMs).toBe(120_000);
    expect(params.params).toMatchObject({
      facing: "back",
      reason: "To see the meter",
      requestedBy: { agentId: "main", sessionKey: "agent:main:chat-7" },
    });
    expect(result?.content).toEqual([{ type: "text", text: "MEDIA:/tmp/taken.jpg" }]);
  });

  it("sends each new phone action as its command, with who asks and in which chat", async () => {
    const tool = createNodesTool({ agentSessionKey: "agent:main:chat-7" });
    const cases: Array<[Record<string, unknown>, string, Record<string, unknown>]> = [
      [{ action: "contacts_pick", query: "  Ada  ", limit: 40 }, "contacts.pick", { query: "Ada", limit: 10 }],
      [{ action: "reminders_list", limit: 5 }, "reminders.list", { limit: 5 }],
      [
        { action: "reminders_add", title: "Buy milk", dueISO: "2026-12-01T09:00:00Z", notes: "Oat" },
        "reminders.propose",
        { title: "Buy milk", dueISO: "2026-12-01T09:00:00Z", notes: "Oat" },
      ],
      [{ action: "clipboard_read" }, "clipboard.read", {}],
      [
        { action: "place_watch", placeName: "Home", lat: 44.81, lon: 20.46, radiusMeters: 20, on: "arrive" },
        "place.watch",
        { name: "Home", lat: 44.81, lon: 20.46, radiusMeters: 100, on: "arrive" },
      ],
      [{ action: "place_watch", placeName: "Here" }, "place.watch", { name: "Here", radiusMeters: 150, on: "both" }],
      [{ action: "place_list" }, "place.list", {}],
      [{ action: "place_unwatch", placeId: "pl-1" }, "place.unwatch", { placeId: "pl-1" }],
    ];
    for (const [args, command, expected] of cases) {
      gatewayMocks.callGatewayTool.mockReset();
      gatewayMocks.callGatewayTool.mockResolvedValue({ payload: { ok: true } });
      await tool.execute("call-1", { node: "phone", reason: "Because", ...args });
      const sent = gatewayMocks.callGatewayTool.mock.calls[0]?.[2] as Record<string, unknown>;
      expect([args.action, sent.command]).toEqual([args.action, command]);
      expect(sent.timeoutMs).toBe(120_000);
      expect(sent.params).toEqual({
        ...expected,
        reason: "Because",
        requestedBy: expect.objectContaining({ agentId: "main", sessionKey: "agent:main:chat-7" }),
      });
    }
  });

  it("cuts a long clipboard text and says so", async () => {
    const tool = createNodesTool({ agentSessionKey: "agent:main:chat-7" });
    gatewayMocks.callGatewayTool.mockReset();
    gatewayMocks.callGatewayTool.mockResolvedValue({ payload: { text: "x".repeat(20_000) } });
    const result = await tool.execute("call-1", { node: "phone", reason: "Paste", action: "clipboard_read" });
    const first = result?.content?.[0] as { text?: string } | undefined;
    const body = JSON.parse(first?.text ?? "{}") as Record<string, unknown>;
    expect(body).toMatchObject({ truncated: true, totalChars: 20_000 });
    expect((body.text as string).length).toBe(8000);
  });

  it("refuses a phone action that lacks what it needs before asking the phone", async () => {
    const tool = createNodesTool();
    const bad: Array<[Record<string, unknown>, RegExp]> = [
      [{ action: "contacts_pick", query: "  " }, /query required/],
      [{ action: "reminders_add" }, /title required/],
      [{ action: "reminders_add", title: "x", dueISO: "soon" }, /dueISO must be/],
      [{ action: "place_watch" }, /placeName required/],
      [{ action: "place_watch", placeName: "Home", lat: 1 }, /lat and lon together/],
      [{ action: "place_watch", placeName: "Home", lat: 91, lon: 0 }, /lat must be/],
      [{ action: "place_watch", placeName: "Home", on: "sometimes" }, /on must be/],
      [{ action: "place_unwatch" }, /placeId required/],
    ];
    gatewayMocks.callGatewayTool.mockReset();
    for (const [args, error] of bad) {
      await expect(tool.execute("call-1", { node: "phone", ...args })).rejects.toThrow(error);
    }
    expect(gatewayMocks.callGatewayTool).not.toHaveBeenCalled();
  });

  it("blocks a raw invoke of the phone's media commands", async () => {
    const tool = createNodesTool();
    for (const invokeCommand of ["photos.pick", "documents.pick", "camera.take"]) {
      await expect(tool.execute("call-1", { action: "invoke", node: "phone", invokeCommand })).rejects.toThrow(
        /blocked to prevent base64 context bloat/,
      );
    }
  });

  it("sends a raw invoke of the other phone verbs to their own actions, so who asks and why cannot be left out", async () => {
    const tool = createNodesTool({ allowMediaInvokeCommands: true });
    const verbs = {
      "location.get": "location_get",
      "calendar.events": "calendar_events",
      "contacts.pick": "contacts_pick",
      "reminders.list": "reminders_list",
      "reminders.propose": "reminders_add",
      "clipboard.read": "clipboard_read",
      "place.watch": "place_watch",
      "place.list": "place_list",
      "Place.Unwatch": "place_unwatch",
    };
    for (const [invokeCommand, action] of Object.entries(verbs)) {
      await expect(
        tool.execute("call-1", {
          action: "invoke",
          node: "phone",
          invokeCommand,
          invokeParamsJson: '{"requestedBy":{"agentId":"other","sessionKey":"agent:other:main"}}',
        }),
      ).rejects.toThrow(`use action="${action}"`);
    }
    expect(gatewayMocks.callGatewayTool).not.toHaveBeenCalled();
  });
});
