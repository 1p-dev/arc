/**
 * Captures shaped by the caller, through the `nodes` tool (Sidekick's `docs/capture-shape-2026-11-15.md`): the
 * shape goes only to a Sidekick advertising `sidekick.capture:shape`, its `note` and `captureId` reach the model,
 * points in a capture go only with `sidekick.input:capture` and come back to Sidekick's pixels when Player One
 * shrank the image, and a slow link makes the defaults smaller.
 */
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SIDEKICK_CAPTURE_SHAPE_CAP,
  SIDEKICK_INPUT_CAPTURE_CAP,
  SIDEKICK_INPUT_PATH_CAP,
  SIDEKICK_INPUT_STRICT_CAP,
} from "../../infra/sidekick-contract.js";

const gatewayMocks = vi.hoisted(() => ({
  callGatewayTool: vi.fn(),
  readGatewayCallOptions: vi.fn(() => ({})),
}));

const nodeUtilsMocks = vi.hoisted(() => ({
  resolveNodeId: vi.fn(async () => "pc-1"),
  resolveNode: vi.fn(async () => ({ nodeId: "pc-1", commands: [] as string[] })),
  listNodes: vi.fn(async () => [] as Array<Record<string, unknown>>),
  resolveNodeIdFromList: vi.fn(() => "pc-1"),
}));

const screenCaptureMocks = vi.hoisted(() => ({
  screenCaptureTempPath: vi.fn(({ ext }: { ext: string }) => `/tmp/capture.${ext}`),
  writeScreenCapturePayloadToFile: vi.fn(async (filePath: string) => ({ path: filePath, bytes: 70 })),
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

vi.mock("./nodes-screen-capture.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./nodes-screen-capture.js")>()),
  screenCaptureTempPath: screenCaptureMocks.screenCaptureTempPath,
  writeScreenCapturePayloadToFile: screenCaptureMocks.writeScreenCapturePayloadToFile,
}));

const { createNodesTool } = await import("./nodes-tool.js");
const { resetCaptureShapeStateForTest } = await import("./nodes-capture-shape.js");

const COMMANDS = ["screen.capture", "windows.list", "ui.snapshot", "input.click", "input.drag"];
const PAINT = { id: 921_452, title: "Untitled - Paint", process: "mspaint.exe", focused: true };

/** Sidekick 1.1.1 advertises both capture caps; 1.1.0 advertises neither. */
function pc(caps: readonly string[]) {
  return {
    nodeId: "pc-1",
    displayName: "Frank's PC",
    connected: true,
    commands: COMMANDS,
    caps: ["sidekick.mode:control", SIDEKICK_INPUT_PATH_CAP, SIDEKICK_INPUT_STRICT_CAP, ...caps],
  };
}
const SIDEKICK_1_1_1 = pc([SIDEKICK_CAPTURE_SHAPE_CAP, SIDEKICK_INPUT_CAPTURE_CAP]);
const SIDEKICK_1_1_0 = pc([]);

/** A real JPEG of the size the answer claims, so the tool's own fitting reads true dimensions. */
async function jpeg(width: number, height: number): Promise<string> {
  const buffer = await sharp({ create: { width, height, channels: 3, background: { r: 40, g: 90, b: 160 } } })
    .jpeg({ quality: 80 })
    .toBuffer();
  return buffer.toString("base64");
}

/** The answer of a 1.1.1 capture of Paint's whole window at its own size. */
async function shapedAnswer(width = 1669, height = 893) {
  return {
    format: "jpeg",
    base64: await jpeg(width, height),
    width,
    height,
    target: { kind: "window", id: PAINT.id, title: PAINT.title },
    captureId: "cap-17",
    quality: 80,
    bytes: 182_000,
    region: { x: 0, y: 0, width, height },
    targetSize: { width, height },
    pixelScale: { x: 1, y: 1 },
    tookMs: 140,
    note: "Image pixels are window pixels: use them as they are.",
  };
}

const CLICKED = {
  action: "input.click",
  effect: "unverifiable",
  route: "pointer",
  mode: "foreground",
  target: { kind: "window", id: PAINT.id, title: PAINT.title },
};

let clock = 0;

function answerWith(payloads: Record<string, unknown>, gatewayMs: Record<string, number> = {}) {
  gatewayMocks.callGatewayTool.mockImplementation(async (_method: string, _opts: unknown, args: unknown) => {
    const command = (args as { command?: string }).command ?? "";
    if (!(command in payloads)) {
      throw new Error(`unexpected command ${command}`);
    }
    clock += gatewayMs[command] ?? 0;
    return { payload: payloads[command] };
  });
}

function sent(command: string): Array<Record<string, unknown>> {
  return gatewayMocks.callGatewayTool.mock.calls
    .map((args) => args[2] as { command: string; params: Record<string, unknown> })
    .filter((args) => args.command === command)
    .map((args) => args.params);
}

function texts(result: { content?: Array<{ type: string; text?: string }> } | undefined): string[] {
  return (result?.content ?? []).flatMap((block) => (block.type === "text" && block.text ? [block.text] : []));
}

const OPUS_5_5 = { modelProvider: "anthropic", modelId: "claude-opus-5-5", modelHasVision: true };
const OPUS_4_6 = { modelProvider: "anthropic", modelId: "claude-opus-4-6", modelHasVision: true };

describe("nodes tool: captures shaped by the caller", () => {
  beforeEach(() => {
    gatewayMocks.callGatewayTool.mockReset();
    gatewayMocks.readGatewayCallOptions.mockReturnValue({});
    nodeUtilsMocks.listNodes.mockReset();
    nodeUtilsMocks.listNodes.mockResolvedValue([SIDEKICK_1_1_1]);
    resetCaptureShapeStateForTest();
    clock = 0;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("asks a 1.1.1 Sidekick for a JPEG at the model's own limit, and an older one for nothing new", async () => {
    answerWith({ "screen.capture": await shapedAnswer() });
    await createNodesTool(OPUS_5_5).execute("c1", { action: "screen_capture" });
    expect(sent("screen.capture")[0]).toMatchObject({ maxLongEdge: 2576, format: "jpeg", quality: 80 });

    // A model before Claude 4.7 reads 1568 px, so that is what is asked for.
    gatewayMocks.callGatewayTool.mockClear();
    await createNodesTool(OPUS_4_6).execute("c2", { action: "screen_capture", format: "png" });
    expect(sent("screen.capture")[0]).toMatchObject({ maxLongEdge: 1568, format: "png" });
    expect(sent("screen.capture")[0]).not.toHaveProperty("quality");

    // An older Sidekick ignores what it does not know, so it is sent none of it.
    nodeUtilsMocks.listNodes.mockResolvedValue([SIDEKICK_1_1_0]);
    gatewayMocks.callGatewayTool.mockClear();
    await createNodesTool(OPUS_5_5).execute("c3", { action: "screen_capture", maxLongEdge: 800, quality: 60 });
    const params = sent("screen.capture")[0];
    for (const key of ["maxLongEdge", "format", "quality", "region"]) {
      expect(params).not.toHaveProperty(key);
    }
  });

  it("refuses a region an older Sidekick cannot crop, before anything is sent", async () => {
    nodeUtilsMocks.listNodes.mockResolvedValue([SIDEKICK_1_1_0]);
    const result = await createNodesTool(OPUS_5_5).execute("c1", {
      action: "screen_capture",
      region: { x: 0, y: 0, width: 400, height: 60 },
    });
    expect(texts(result)[0]).toContain("update Sidekick (1.1.1 or later) to capture a region");
    expect(gatewayMocks.callGatewayTool).not.toHaveBeenCalled();
  });

  it("shows the model Sidekick's note and passes the captureId through, the image untouched", async () => {
    const answer = await shapedAnswer();
    answerWith({ "screen.capture": answer });
    const result = await createNodesTool(OPUS_5_5).execute("c1", {
      action: "screen_capture",
      region: { x: 10, y: 0, width: 600, height: 80 },
    });
    expect(sent("screen.capture")[0]).toMatchObject({ region: { x: 10, y: 0, width: 600, height: 80 } });
    expect(texts(result)).toContain(answer.note);
    expect(result?.details).toMatchObject({ captureId: "cap-17", format: "jpeg", pixelScale: { x: 1, y: 1 } });
    const image = result?.content?.find((block) => block.type === "image") as { data: string } | undefined;
    expect(image?.data).toBe(answer.base64);
  });

  it("writes the line itself when Player One has to shrink the image, and scales capture points back", async () => {
    // A 1.1.0-sized window capture reaching a standard-tier model: 1568 x 838 is 1680 patches, over its 1568.
    const answer = {
      ...(await shapedAnswer(1568, 838)),
      note: "Image pixels are window pixels: use them as they are.",
    };
    answerWith({ "screen.capture": answer, "windows.list": { windows: [PAINT] }, "input.click": CLICKED });
    const tool = createNodesTool(OPUS_4_6);

    const shot = await tool.execute("c1", { action: "screen_capture", window: String(PAINT.id) });
    const line = texts(shot).find((text) => text.startsWith("Image "));
    expect(line).toContain("Player One shrank Sidekick's 1568 x 838 image to fit this model");
    expect(line).toContain('pass capture: "cap-17"');
    expect(texts(shot)).not.toContain(answer.note);
    const shown = (shot?.details as { shown?: { width: number; height: number } } | undefined)?.shown;
    expect(shown?.width).toBeLessThan(1568);

    // A point in the image the model saw is sent as a point in the image Sidekick sent.
    await tool.execute("c2", { action: "input_click", window: String(PAINT.id), x: 100, y: 50, capture: "cap-17" });
    const click = sent("input.click")[0];
    expect(click).toMatchObject({ capture: "cap-17" });
    expect(click.x).toBe(Math.round(100 * (1568 / (shown?.width ?? 1))));
    expect(click.y).toBe(Math.round(50 * (838 / (shown?.height ?? 1))));
  });

  it("sends capture with a click and a drag to a 1.1.1 Sidekick, and tells an older one's user to update", async () => {
    answerWith({ "windows.list": { windows: [PAINT] }, "input.click": CLICKED, "input.drag": CLICKED });
    const tool = createNodesTool(OPUS_5_5);
    await tool.execute("c1", { action: "input_click", window: "paint", x: 600, y: 288, capture: "cap-17" });
    await tool.execute("c2", {
      action: "input_drag",
      window: "paint",
      dragPath: [
        { x: 10, y: 10 },
        { x: 60, y: 40 },
      ],
      capture: "cap-17",
    });
    expect(sent("input.click")[0]).toMatchObject({ x: 600, y: 288, capture: "cap-17" });
    expect(sent("input.drag")[0]).toMatchObject({
      capture: "cap-17",
      path: [
        { x: 10, y: 10 },
        { x: 60, y: 40 },
      ],
    });

    nodeUtilsMocks.listNodes.mockResolvedValue([SIDEKICK_1_1_0]);
    gatewayMocks.callGatewayTool.mockClear();
    const older = await tool.execute("c3", { action: "input_click", window: "paint", x: 6, y: 2, capture: "cap-17" });
    expect(texts(older)[0]).toContain("update Sidekick (1.1.1 or later) to act on a capture's image pixels");
    expect(gatewayMocks.callGatewayTool).not.toHaveBeenCalled();
  });

  it("asks for smaller captures once a capture shows the link is slow, and says so", async () => {
    // 400 KB of base64 in 4 s, of which the computer spent 100 ms: about 100 KB/s.
    const slow = { ...(await shapedAnswer(40, 20)), base64: "A".repeat(400 * 1024), tookMs: 100 };
    answerWith({ "screen.capture": slow }, { "screen.capture": 4000 });
    const tool = createNodesTool({ ...OPUS_5_5, modelHasVision: false });

    await tool.execute("c1", { action: "screen_capture" });
    expect(sent("screen.capture")[0]).toMatchObject({ maxLongEdge: 2576, quality: 80 });

    const second = await tool.execute("c2", { action: "screen_capture" });
    expect(sent("screen.capture")[1]).toMatchObject({ maxLongEdge: 1280, quality: 60 });
    expect(texts(second).join("\n")).toContain("The link to this computer is slow");

    // What the agent asks for explicitly is sent as asked.
    await tool.execute("c3", { action: "screen_capture", maxLongEdge: 2000, quality: 90 });
    expect(sent("screen.capture")[2]).toMatchObject({ maxLongEdge: 2000, quality: 90 });
  });

  it("takes a 2560 px capture of about 5 MB of base64 without overflowing the stack", async () => {
    // Noise in the top third makes a PNG of about 3.6 MB, nearly 5 MB once in base64.
    const width = 2560;
    const height = 1440;
    const raw = Buffer.alloc(width * height * 3, 0x30);
    const noisy = Math.floor(raw.length * 0.33);
    let seed = 0x9e3779b9;
    for (let i = 0; i < noisy; i += 1) {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      raw[i] = seed & 0xff;
    }
    const png = await sharp(raw, { raw: { width, height, channels: 3 } })
      .png({ compressionLevel: 6 })
      .toBuffer();
    const base64 = png.toString("base64");
    expect(base64.length).toBeGreaterThan(3 * 1024 * 1024);
    answerWith({
      "screen.capture": {
        format: "png",
        base64,
        width,
        height,
        target: { kind: "display", id: "DISPLAY1" },
        captureId: "cap-3",
        bytes: png.length,
        region: { x: 0, y: 0, width, height },
        targetSize: { width, height },
        pixelScale: { x: 1, y: 1 },
        tookMs: 900,
        note: "Image pixels are display pixels: use them as they are.",
      },
    });

    const result = await createNodesTool(OPUS_5_5).execute("c1", { action: "screen_capture", format: "png" });

    // 2560 x 1440 is exactly 4784 patches: within Claude 4.7's limits, so it passes through as sent.
    const image = result?.content?.find((block) => block.type === "image") as { data: string } | undefined;
    expect(image?.data).toBe(base64);
    expect(texts(result)).toContain("Image pixels are display pixels: use them as they are.");
  }, 30_000);
});
