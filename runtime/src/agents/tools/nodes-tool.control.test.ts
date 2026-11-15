import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SIDEKICK_CAPTURE_SHAPE_CAP,
  SIDEKICK_INPUT_BATCHED_CAP,
  SIDEKICK_INPUT_CAPTURE_CAP,
  SIDEKICK_INPUT_COMMON_PARAMS,
  SIDEKICK_INPUT_PARAMS_BY_VERB,
  SIDEKICK_INPUT_PATH_CAP,
  SIDEKICK_INPUT_REPLACE_CAP,
  SIDEKICK_INPUT_STRICT_CAP,
  SIDEKICK_WINDOWS_OWNER_CAP,
} from "../../infra/sidekick-contract.js";

const gatewayMocks = vi.hoisted(() => ({
  callGatewayTool: vi.fn(),
  readGatewayCallOptions: vi.fn(() => ({})),
}));

const nodeUtilsMocks = vi.hoisted(() => ({
  resolveNodeId: vi.fn(async () => "pc-1"),
  resolveNode: vi.fn(
    async (): Promise<{ nodeId: string; commands?: string[]; caps?: string[] }> => ({
      nodeId: "pc-1",
      commands: [],
    }),
  ),
  listNodes: vi.fn(async () => [] as Array<{ nodeId: string; commands?: string[]; connectedAtMs?: number }>),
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

// Nothing in `nodes-control.ts` is doubled: the parsing, the table, the one-line
// result and every refusal sentence are the real ones, so this suite proves the
// wiring against the same code the agent runs.
const { createNodesTool } = await import("./nodes-tool.js");

const CONTROL_COMMANDS = [
  "screen.capture",
  "screen.displays",
  "windows.list",
  "ui.snapshot",
  "ui.verify",
  "input.click",
  "input.type",
  "input.key",
  "input.scroll",
  "input.drag",
];

/** What Sidekick 1.1.0 on Windows advertises it takes beyond its verbs. */
const FEATURE_CAPS = [
  SIDEKICK_INPUT_PATH_CAP,
  SIDEKICK_INPUT_REPLACE_CAP,
  SIDEKICK_INPUT_BATCHED_CAP,
  SIDEKICK_INPUT_STRICT_CAP,
  SIDEKICK_WINDOWS_OWNER_CAP,
];

/** What Sidekick 1.1.1 adds: captures shaped by the caller, and points in a capture's pixels. */
const CAPTURE_CAPS = [SIDEKICK_CAPTURE_SHAPE_CAP, SIDEKICK_INPUT_CAPTURE_CAP];

/** A computer on Sidekick 1.1.0; `features: []` is one from before it, which advertises none. */
function sidekickPc(mode = "control", features: readonly string[] = FEATURE_CAPS) {
  return {
    nodeId: "pc-1",
    displayName: "Frank's PC",
    connected: true,
    commands: CONTROL_COMMANDS,
    caps: [`sidekick.mode:${mode}`, ...features],
  };
}

const SNAPSHOT_PAYLOAD = {
  window: { id: 331_942, title: "Untitled - Notepad", process: "Notepad.exe", focused: true },
  snapshotId: "snap-9f2",
  elements: [
    { token: "e1", index: 1, role: "Document", label: "Text editor", value: "hello" },
    { token: "e2", index: 4, role: "Button", label: "Add New Tab" },
  ],
  totalElementCount: 2,
};

const WORD_WINDOW = { id: 331_942, title: "Report - Word", process: "WINWORD.EXE", focused: true };

/**
 * What the lookup behind `find` gets back.
 *
 * The window row is there on purpose: the companion's `query` returns the
 * matching elements AND their ancestors, and this one's title contains "Save"
 * too, so only the tool's own filtering keeps a click off the window.
 */
const SAVE_LOOKUP = {
  window: WORD_WINDOW,
  snapshotId: "s00000002",
  elements: [
    { token: "s00000002:0", index: 0, role: "Window", label: "Save changes to Report?" },
    { token: "s00000002:4", index: 4, role: "Button", label: "Save" },
    { token: "s00000002:7", index: 7, role: "Button", label: "Save as" },
  ],
  totalElementCount: 3,
};

/** The same window after a redraw: same controls, tokens of a newer snapshot. */
const REDRAWN_LOOKUP = {
  ...SAVE_LOOKUP,
  snapshotId: "s00000005",
  elements: SAVE_LOOKUP.elements.map((element) => ({
    ...element,
    token: element.token.replace("s00000002", "s00000005"),
  })),
};

/** Two ways of saving and no exact match between them: a refusal, never a guess. */
const SAVE_MENU = {
  ...SAVE_LOOKUP,
  elements: [
    { token: "s00000002:7", index: 7, role: "Button", label: "Save as" },
    { token: "s00000002:9", index: 9, role: "MenuItem", label: "Save all" },
  ],
  totalElementCount: 2,
};

/**
 * A Mac window as the lookup sees it when nothing scoped the snapshot.
 *
 * TextEdit's text area reports its own text as its label, so there is no stable
 * label to name it by and no `query` to send; its role is the only one of its
 * kind here, which is what makes the find answer.
 */
const TEXTEDIT_LOOKUP = {
  window: { id: 77, title: "finding two", process: "TextEdit", focused: true },
  snapshotId: "s00000008",
  elements: [
    { token: "s00000008:0", index: 0, role: "AXWindow", label: "finding two" },
    { token: "s00000008:3", index: 3, role: "AXTextArea", label: "finding two", value: "finding two" },
    { token: "s00000008:6", index: 6, role: "AXButton", label: "Close" },
  ],
  totalElementCount: 3,
};

/** The same window split in two, where the role no longer names one element. */
const TWO_TEXT_AREAS = {
  ...TEXTEDIT_LOOKUP,
  elements: [
    { token: "s00000008:3", index: 3, role: "AXTextArea", label: "finding two" },
    { token: "s00000008:4", index: 4, role: "AXTextArea", label: "finding three" },
  ],
  totalElementCount: 2,
};

const TEXTEDIT_TYPE = {
  action: "input.type",
  effect: "confirmed",
  route: "accessibility",
  mode: "background",
  target: { kind: "window", id: 77, title: "finding two", element: "s00000008:3" },
  evidence: "value_readback",
  pointerMoved: false,
};

const SAVED_SNAPSHOT = {
  window: WORD_WINDOW,
  snapshotId: "s00000003",
  elements: [{ token: "s00000003:4", index: 4, role: "Button", label: "Saved" }],
  totalElementCount: 1,
};

const SAVE_CLICK = {
  action: "input.click",
  effect: "unverifiable",
  route: "accessibility",
  mode: "background",
  target: { kind: "window", id: 331_942, title: "Report - Word", element: "s00000002:4" },
};

const CONFIRMED_TYPE = {
  action: "input.type",
  effect: "confirmed",
  route: "accessibility",
  mode: "background",
  target: { kind: "window", id: 331_942, title: "Untitled - Notepad", element: "e1" },
  evidence: "value_readback",
  pointerMoved: false,
};

/** Every input verb delivered, for the tests about what was sent rather than what came back. */
const DELIVERED_EVERY_VERB = Object.fromEntries(
  ["input.click", "input.type", "input.key", "input.scroll", "input.drag"].map((action) => [
    action,
    { ...SAVE_CLICK, action, target: { kind: "window", id: 331_942, title: "Report - Word" } },
  ]),
);

/**
 * A clock the gateway mock moves, so how long a leg took is a test input.
 *
 * It stands still unless a test says otherwise, which is what keeps every
 * expectation below free of milliseconds: a leg that took no time is never
 * slow, and the result reads exactly as it did before there were timings.
 */
let clock = 0;

/**
 * Answer each verb from one map, so a test says only what it cares about.
 *
 * A list answers one call at a time and then repeats its last entry, which is
 * how a test says "stale, then delivered" about one verb, or tells the lookup
 * snapshot from the snapshot after the action.
 *
 * The second map is how long the gateway sees each verb take, for the legs
 * whose timing is the thing under test.
 */
function answerWith(payloads: Record<string, unknown>, gatewayMs: Record<string, number> = {}) {
  const served: Record<string, number> = {};
  gatewayMocks.callGatewayTool.mockImplementation(async (_method: string, _opts: unknown, args: unknown) => {
    const command = (args as { command?: string } | undefined)?.command ?? "";
    if (!(command in payloads)) {
      throw new Error(`unexpected command ${command}`);
    }
    clock += gatewayMs[command] ?? 0;
    const answer = payloads[command];
    if (!Array.isArray(answer)) {
      return { payload: answer };
    }
    const turn = served[command] ?? 0;
    served[command] = turn + 1;
    return { payload: answer[Math.min(turn, answer.length - 1)] };
  });
}

/** The commands a verb sent, in order, so a test can prove what never ran. */
function invokedCommands(): string[] {
  return gatewayMocks.callGatewayTool.mock.calls.map(
    (args) => (args[2] as { command?: string } | undefined)?.command ?? "",
  );
}

function resultText(result: { content?: Array<{ type: string; text?: string }> } | undefined): string {
  const first = result?.content?.[0];
  return first && "text" in first ? (first.text ?? "") : "";
}

function invokedWith(command: string): Record<string, unknown> | undefined {
  const call = gatewayMocks.callGatewayTool.mock.calls.find(
    (args) => (args[2] as { command?: string } | undefined)?.command === command,
  );
  return call?.[2] as Record<string, unknown> | undefined;
}

/** Every call of one verb, for the paths that make the same one twice. */
function everyInvokeOf(command: string): Record<string, unknown>[] {
  return gatewayMocks.callGatewayTool.mock.calls
    .map((args) => args[2] as Record<string, unknown> | undefined)
    .filter((args): args is Record<string, unknown> => args?.command === command);
}

describe("createNodesTool Sidekick control actions", () => {
  beforeEach(() => {
    gatewayMocks.callGatewayTool.mockReset();
    gatewayMocks.readGatewayCallOptions.mockReset();
    gatewayMocks.readGatewayCallOptions.mockReturnValue({});
    nodeUtilsMocks.listNodes.mockReset();
    nodeUtilsMocks.listNodes.mockResolvedValue([sidekickPc()]);
    nodeUtilsMocks.resolveNode.mockReset();
    nodeUtilsMocks.resolveNode.mockResolvedValue({ nodeId: "pc-1", commands: CONTROL_COMMANDS });
    clock = 0;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("snapshots a window by id and hands back the element table", async () => {
    answerWith({ "ui.snapshot": SNAPSHOT_PAYLOAD });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", { action: "ui_snapshot", window: "331942", maxElements: 200 });

    expect(invokedWith("ui.snapshot")).toMatchObject({
      nodeId: "pc-1",
      params: { window: 331_942, maxElements: 200 },
    });
    expect(result?.content).toEqual([
      {
        type: "text",
        text: [
          'window 331942 "Untitled - Notepad" (Notepad.exe), snapshot snap-9f2: 2 elements.',
          "",
          "index  role      label        value  token",
          "1      Document  Text editor  hello  e1",
          "4      Button    Add New Tab         e2",
        ].join("\n"),
      },
    ]);
    expect(result?.details).toMatchObject({ snapshotId: "snap-9f2" });
  });

  it("finds the window by title first, then snapshots it", async () => {
    answerWith({
      "windows.list": {
        windows: [
          { id: 331_942, title: "Untitled - Notepad" },
          { id: 44, title: "Inbox - Outlook" },
        ],
      },
      "ui.snapshot": SNAPSHOT_PAYLOAD,
    });
    const tool = createNodesTool();

    await tool.execute("call-1", { action: "ui_snapshot", window: "notepad", query: "Tab" });

    expect(invokedWith("ui.snapshot")).toMatchObject({ params: { window: 331_942, query: "Tab" } });
  });

  it("clicks an element in the background and says the click was delivered, not done", async () => {
    answerWith({
      "input.click": {
        action: "input.click",
        effect: "unverifiable",
        route: "accessibility",
        mode: "background",
        target: { kind: "window", id: 331_942, title: "Untitled - Notepad", element: "e2" },
        evidence: "Performed UIA Invoke on [4]",
        pointerMoved: false,
      },
    });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", { action: "input_click", window: "331942", element: "e2" });

    expect(invokedWith("input.click")).toMatchObject({ params: { window: 331_942, element: "e2" } });
    expect(invokedWith("input.click")?.params).not.toHaveProperty("background");
    expect(result?.content).toEqual([
      {
        type: "text",
        text: 'input.click delivered via accessibility (unverifiable) on window 331942 "Untitled - Notepad" (element e2), background, the pointer did not move, evidence Performed UIA Invoke on [4]; verify with ui_verify or ui_snapshot before relying on it.',
      },
    ]);
  });

  it("turns foreground into the takeover pair and reports the pointer moving", async () => {
    answerWith({
      "input.click": {
        action: "input.click",
        effect: "unverifiable",
        route: "global_input",
        mode: "foreground",
        target: { kind: "window", id: 331_942, element: "e2" },
        pointerMoved: true,
        acquired: true,
      },
    });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", {
      action: "input_click",
      window: "331942",
      element: "e2",
      foreground: true,
    });

    expect(invokedWith("input.click")).toMatchObject({
      params: { window: 331_942, element: "e2", background: false, takeover: true },
    });
    expect(result?.content?.[0]).toMatchObject({ text: expect.stringContaining("took the foreground") });
  });

  it("types through an element and reports a confirmed action plainly", async () => {
    answerWith({ "input.type": CONFIRMED_TYPE });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", {
      action: "input_type",
      window: "331942",
      element: "e1",
      text: "hello",
    });

    expect(invokedWith("input.type")).toMatchObject({ params: { window: 331_942, element: "e1", text: "hello" } });
    expect(result?.content).toEqual([
      {
        type: "text",
        text: 'input.type confirmed via accessibility on window 331942 "Untitled - Notepad" (element e1), background, the pointer did not move, evidence value_readback.',
      },
    ]);
  });

  it("types the spaces at the edges of the text, since that is how a word is appended", async () => {
    answerWith({ "input.type": CONFIRMED_TYPE });
    const tool = createNodesTool();

    await tool.execute("call-1", { action: "input_type", window: "331942", element: "e1", text: " twice " });

    expect(invokedWith("input.type")).toMatchObject({ params: { text: " twice " } });
  });

  it("presses a hotkey and scrolls one axis", async () => {
    answerWith({
      "input.key": { action: "input.key", effect: "unverifiable", route: "synthetic_events" },
      "input.scroll": { action: "input.scroll", effect: "unverifiable", route: "global_input" },
    });
    const tool = createNodesTool();

    await tool.execute("call-1", { action: "input_key", window: "331942", keys: "ctrl+s" });
    await tool.execute("call-2", { action: "input_scroll", window: "331942", dy: 3 });

    expect(invokedWith("input.key")).toMatchObject({ params: { window: 331_942, keys: "ctrl+s" } });
    expect(invokedWith("input.scroll")).toMatchObject({ params: { window: 331_942, dy: 3 } });
    expect(invokedWith("input.scroll")?.params).not.toHaveProperty("dx");
  });

  // The Paint attempt on mai: there is no element to click for a stroke, so the
  // model had nothing to reach for. A drag is the whole of the answer, and it
  // takes the pointer without being asked because there is no other way to draw.
  it("drags between two points and takes the foreground without being asked", async () => {
    answerWith({
      "input.drag": {
        action: "input.drag",
        effect: "unverifiable",
        route: "global_input",
        mode: "foreground",
        target: { kind: "window", id: 331_942, title: "Untitled - Paint" },
        pointerMoved: true,
        acquired: true,
      },
    });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", {
      action: "input_drag",
      window: "331942",
      from: { x: 120, y: 300 },
      to: { x: 480, y: 300 },
      durationMs: 400,
    });

    expect(invokedWith("input.drag")).toMatchObject({
      nodeId: "pc-1",
      params: {
        window: 331_942,
        from: { x: 120, y: 300 },
        to: { x: 480, y: 300 },
        durationMs: 400,
        background: false,
        takeover: true,
      },
    });
    expect(result?.content).toEqual([
      {
        type: "text",
        text: 'input.drag delivered via global_input (unverifiable) on window 331942 "Untitled - Paint", foreground, the pointer moved, took the foreground; verify with ui_verify or ui_snapshot before relying on it.',
      },
    ]);
  });

  it("drags one element onto another with the button it was given", async () => {
    answerWith({ "input.drag": { action: "input.drag", effect: "unverifiable", route: "global_input" } });
    const tool = createNodesTool();

    await tool.execute("call-1", {
      action: "input_drag",
      window: "331942",
      fromElement: "e2",
      toElement: "e5",
      button: "right",
    });

    expect(invokedWith("input.drag")).toMatchObject({
      params: { window: 331_942, from: { element: "e2" }, to: { element: "e5" }, button: "right" },
    });
    // A single action is never batched: its answer is the one that reports what it opened.
    expect(invokedWith("input.drag")?.params).not.toHaveProperty("batched");
  });

  it("draws along a path as the whole stroke, in place of from and to", async () => {
    answerWith({ "input.drag": { action: "input.drag", effect: "unverifiable", route: "global_input" } });
    const tool = createNodesTool();
    const square = [
      { x: 100, y: 100 },
      { x: 300, y: 100 },
      { x: 300, y: 300 },
      { x: 100, y: 300 },
      { x: 100, y: 100 },
    ];

    await tool.execute("call-1", { action: "input_drag", window: "331942", dragPath: square, durationMs: 2000 });

    expect(invokedWith("input.drag")?.params).toEqual({
      window: 331_942,
      path: square,
      durationMs: 2000,
      background: false,
      takeover: true,
    });
  });

  it("refuses a path with ends, or out of bounds, before anything is sent", async () => {
    const tool = createNodesTool();
    const path = [
      { x: 1, y: 2 },
      { x: 3, y: 4 },
    ];

    await expect(
      tool.execute("call-1", { action: "input_drag", window: "paint", dragPath: path, to: { x: 5, y: 6 } }),
    ).rejects.toThrow("input_drag takes dragPath or from and to, not both");
    await expect(
      tool.execute("call-2", { action: "input_drag", window: "paint", dragPath: path, durationMs: 10_001 }),
    ).rejects.toThrow("at most 10000");
    await expect(
      tool.execute("call-3", { action: "input_drag", window: "paint", dragPath: [{ x: 1, y: 2 }] }),
    ).rejects.toThrow("input_drag dragPath takes 2 to 500 points in window pixels, not 1");
    expect(gatewayMocks.callGatewayTool).not.toHaveBeenCalled();
  });

  // A Sidekick from before 1.1.0 refuses a path for want of `from`. It advertises no `sidekick.input:path`, so the
  // path is answered "update Sidekick" before anything is sent, the window listing too.
  it("tells the agent to update Sidekick for a path, and sends nothing, when the computer does not advertise it", async () => {
    nodeUtilsMocks.listNodes.mockResolvedValue([sidekickPc("control", [])]);
    answerWith({ "windows.list": { windows: [{ id: 331_942, title: "Untitled - Paint" }] } });
    const path = [
      { x: 1, y: 2 },
      { x: 3, y: 4 },
    ];

    const result = await createNodesTool().execute("call-1", { action: "input_drag", window: "Paint", dragPath: path });

    expect(invokedCommands()).toEqual([]);
    expect(resultText(result)).toBe(
      "update Sidekick (1.1.0 or later) to drag along a path: the Sidekick on this computer does not take dragPath (it does not advertise sidekick.input:path), so nothing was sent. Ask the user to update Sidekick on this computer; until then, draw the stroke as straight drags, point to point.",
    );
    expect(result?.details).toMatchObject({
      status: "unsupported",
      command: "input.drag",
      param: "dragPath",
      cap: "sidekick.input:path",
    });
  });

  it("keeps a parameter refusal on a straight drag as the computer worded it", async () => {
    answerWith({
      "input.drag": { ok: false, error: { code: "SIDEKICK_INVALID_PARAMS", message: "durationMs is 20000" } },
    });
    const refused = createNodesTool().execute("call-1", {
      action: "input_drag",
      window: "331942",
      from: { x: 1, y: 2 },
      to: { x: 3, y: 4 },
    });
    await expect(refused).rejects.toThrow("durationMs is 20000");
    await expect(refused).rejects.not.toThrow("update Sidekick");
  });

  describe("replace", () => {
    const SET = { ...CONFIRMED_TYPE, effect: "unverifiable", evidence: undefined };

    it("sets the field's value on a computer that advertises replace, and passes an unverifiable answer through", async () => {
      answerWith({ "input.type": SET });
      const tool = createNodesTool();

      const result = await tool.execute("call-1", {
        action: "input_type",
        window: "331942",
        element: "e1",
        text: "150",
        replace: true,
      });

      // One call: nothing is asked of the computer first.
      expect(everyInvokeOf("input.type").map((call) => call.params)).toEqual([
        { window: 331_942, text: "150", replace: true, element: "e1" },
      ]);
      expect(resultText(result)).toContain("input.type delivered via accessibility (unverifiable)");
      expect(resultText(result)).toContain("verify with ui_verify or ui_snapshot before relying on it");

      // An empty text clears the field.
      await tool.execute("call-2", { action: "input_type", window: "331942", element: "e1", text: "", replace: true });
      expect(everyInvokeOf("input.type")[1]?.params).toEqual({
        window: 331_942,
        text: "",
        replace: true,
        element: "e1",
      });
    });

    // A Sidekick from before 1.1.0 takes `replace` without refusing it and types the text after the field's old
    // value. It advertises no `sidekick.input:replace`, so the replace is never sent to it.
    it("tells the agent to update Sidekick, and sends nothing, when the computer does not advertise replace", async () => {
      nodeUtilsMocks.listNodes.mockResolvedValue([sidekickPc("control", [])]);
      answerWith({ "windows.list": { windows: [WORD_WINDOW] }, "input.type": SET });

      const result = await createNodesTool().execute("call-1", {
        action: "input_type",
        window: "Report",
        element: "e1",
        text: "150",
        replace: true,
      });

      expect(invokedCommands()).toEqual([]);
      expect(resultText(result)).toBe(
        "update Sidekick (1.1.0 or later) to set a field's value: the Sidekick on this computer does not take replace (it does not advertise sidekick.input:replace), so nothing was sent. Ask the user to update Sidekick on this computer; until then, select the old text with a foreground ctrl+a (cmd+a on a Mac) and type over it.",
      );
      expect(result?.details).toMatchObject({
        status: "unsupported",
        command: "input.type",
        param: "replace",
        cap: "sidekick.input:replace",
      });
    });

    it("keeps a parameter refusal from a computer that takes replace in its own words", async () => {
      answerWith({
        "input.type": { ok: false, error: { code: "SIDEKICK_INVALID_PARAMS", message: "window 0 is not one" } },
      });
      const refused = createNodesTool().execute("call-1", {
        action: "input_type",
        window: "331942",
        element: "e1",
        text: "150",
        replace: true,
      });
      await expect(refused).rejects.toThrow("window 0 is not one");
      await expect(refused).rejects.not.toThrow("update Sidekick");
    });

    it("refuses a replace with no element, in the foreground or on another verb before anything is sent", async () => {
      const tool = createNodesTool();
      await expect(
        tool.execute("call-1", { action: "input_type", window: "331942", text: "150", replace: true }),
      ).rejects.toThrow("input_type replace sets the value of one field, so it needs element");
      await expect(
        tool.execute("call-2", {
          action: "input_type",
          window: "331942",
          element: "e1",
          text: "150",
          replace: true,
          foreground: true,
        }),
      ).rejects.toThrow("never needs the foreground");
      await expect(
        tool.execute("call-3", { action: "input_click", window: "331942", element: "e2", replace: true }),
      ).rejects.toThrow("replace is only for typing (input_type, or a type step), not input_click");
      expect(gatewayMocks.callGatewayTool).not.toHaveBeenCalled();
    });
  });

  it("drives an older Sidekick as before for everything but replace and path", async () => {
    nodeUtilsMocks.listNodes.mockResolvedValue([sidekickPc("control", [])]);
    answerWith(DELIVERED_EVERY_VERB);
    const tool = createNodesTool();

    await tool.execute("call-1", { action: "input_click", window: "331942", element: "e2" });
    await tool.execute("call-2", { action: "input_type", window: "331942", element: "e1", text: "150" });
    await tool.execute("call-3", { action: "input_key", window: "331942", keys: "ctrl+s", foreground: true });
    await tool.execute("call-4", { action: "input_scroll", window: "331942", dy: 3 });
    await tool.execute("call-5", { action: "input_drag", window: "331942", from: { x: 1, y: 2 }, to: { x: 3, y: 4 } });

    expect(gatewayMocks.callGatewayTool.mock.calls.map((args) => args[2])).toEqual([
      expect.objectContaining({ command: "input.click", params: { window: 331_942, element: "e2" } }),
      expect.objectContaining({ command: "input.type", params: { window: 331_942, text: "150", element: "e1" } }),
      expect.objectContaining({
        command: "input.key",
        params: { window: 331_942, keys: "ctrl+s", background: false, takeover: true },
      }),
      expect.objectContaining({ command: "input.scroll", params: { window: 331_942, dy: 3 } }),
      expect.objectContaining({
        command: "input.drag",
        params: { window: 331_942, from: { x: 1, y: 2 }, to: { x: 3, y: 4 }, background: false, takeover: true },
      }),
    ]);
  });

  // A companion advertising `sidekick.input:strict` refuses any input param outside its verb's set
  // (`SIDEKICK_INPUT_PARAMS_BY_VERB`, pinned to Sidekick's list in `gateway/sidekick-contract.test.ts`). Every way
  // the tool builds an input call is driven here: nothing it sent may fall outside that set, and every param in it
  // must be exercised, so a param added on either side fails here until the other side has it too.
  it("sends each input verb only the params a strict Sidekick accepts for it", async () => {
    answerWith({ ...DELIVERED_EVERY_VERB, "ui.snapshot": SAVE_LOOKUP, "windows.list": { windows: [WORD_WINDOW] } });
    nodeUtilsMocks.listNodes.mockResolvedValue([sidekickPc("control", [...FEATURE_CAPS, ...CAPTURE_CAPS])]);
    const tool = createNodesTool();
    const window = "331942";
    const calls: Array<Record<string, unknown>> = [
      { action: "input_click", element: "e2", button: "right" },
      { action: "input_click", x: 10, y: 20, foreground: true },
      { action: "input_click", x: 600, y: 288, capture: "cap-17" },
      { action: "input_drag", from: { x: 1, y: 2 }, to: { x: 3, y: 4 }, capture: "cap-17" },
      { action: "input_click", find: { role: "Button", label: "Save" } },
      { action: "input_type", element: "e1", text: "150" },
      { action: "input_type", element: "e1", text: "", replace: true },
      { action: "input_type", text: "hi", foreground: true },
      { action: "input_type", find: { role: "Button", label: "Save" }, text: "x", replace: true },
      { action: "input_key", keys: "tab" },
      { action: "input_key", keys: "ctrl+s", foreground: true },
      { action: "input_scroll", dx: 2 },
      { action: "input_scroll", dy: -3, foreground: true },
      { action: "input_drag", from: { x: 1, y: 2 }, to: { x: 3, y: 4 }, durationMs: 400 },
      { action: "input_drag", fromElement: "e1", toElement: "e2", button: "right" },
      {
        action: "input_drag",
        dragPath: [
          { x: 1, y: 2 },
          { x: 3, y: 4 },
        ],
      },
      {
        action: "input_steps",
        steps: [
          { kind: "type", element: "e1", text: "150", replace: true },
          { kind: "key", keys: "tab" },
          { kind: "scroll", dy: 2 },
          { kind: "drag", from: { x: 1, y: 2 }, to: { x: 3, y: 4 } },
          { kind: "click", element: "e2" },
        ],
      },
      {
        action: "input_steps",
        capture: "cap-17",
        steps: [
          { kind: "click", x: 40, y: 50 },
          {
            kind: "drag",
            dragPath: [
              { x: 1, y: 2 },
              { x: 3, y: 4 },
            ],
          },
        ],
      },
    ];
    for (const [index, call] of calls.entries()) {
      await tool.execute(`call-${index}`, { window, ...call });
    }

    const sent = new Map<string, Set<string>>();
    for (const [, , args] of gatewayMocks.callGatewayTool.mock.calls) {
      const { command, params } = args as { command: string; params: Record<string, unknown> };
      if (command.startsWith("input.")) {
        const keys = sent.get(command) ?? new Set<string>();
        Object.keys(params).forEach((key) => keys.add(key));
        sent.set(command, keys);
      }
    }
    for (const [verb, own] of Object.entries<readonly string[]>(SIDEKICK_INPUT_PARAMS_BY_VERB)) {
      const accepted = new Set<string>([...own, ...SIDEKICK_INPUT_COMMON_PARAMS]);
      const keys = [...(sent.get(verb) ?? [])];
      expect(
        keys.filter((key) => !accepted.has(key)),
        `${verb} sent a param outside its set`,
      ).toEqual([]);
      expect(
        own.filter((key) => !keys.includes(key)),
        `${verb}'s own params, each exercised here`,
      ).toEqual([]);
    }
    // The params every verb takes, each sent by some verb here. A click is sent `batched` only before another step,
    // which needs the commit question's model, so its batched is the one not exercised directly.
    const everySent = new Set([...sent.values()].flatMap((keys) => [...keys]));
    expect(SIDEKICK_INPUT_COMMON_PARAMS.filter((key) => !everySent.has(key))).toEqual([]);
  });

  it("refuses a drag with one end missing before it costs a listing", async () => {
    const tool = createNodesTool();

    await expect(
      tool.execute("call-1", { action: "input_drag", window: "paint", from: { x: 1, y: 2 } }),
    ).rejects.toThrow("input_drag needs to (a point {x, y} in window pixels) or toElement (a token from ui_snapshot)");
    expect(gatewayMocks.callGatewayTool).not.toHaveBeenCalled();
  });

  // Every companion in the field today serves the other four input verbs and
  // not this one, so this is the answer a drag gets until the driver ships it.
  // The control below is what makes the refusal about the verb.
  it("says so when the computer does not offer dragging, and still clicks", async () => {
    const noDrag = { ...sidekickPc(), commands: CONTROL_COMMANDS.filter((command) => command !== "input.drag") };
    nodeUtilsMocks.resolveNode.mockResolvedValue(noDrag);
    nodeUtilsMocks.listNodes.mockResolvedValue([noDrag]);
    answerWith({ "input.click": { action: "input.click", effect: "unverifiable", route: "accessibility" } });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", {
      action: "input_drag",
      node: "pc-1",
      window: "331942",
      from: { x: 1, y: 2 },
      to: { x: 3, y: 4 },
    });

    expect(result?.content).toEqual([
      {
        type: "text",
        text: "this computer does not offer dragging and drawing; it may be an older Sidekick or a headless node",
      },
    ]);
    expect(gatewayMocks.callGatewayTool).not.toHaveBeenCalled();

    const clicked = await tool.execute("call-2", {
      action: "input_click",
      node: "pc-1",
      window: "331942",
      element: "e2",
    });
    expect(clicked?.content?.[0]).toMatchObject({ text: expect.stringContaining("input.click delivered") });
  });

  it("reads a drag's refusals through the same table as a click's", async () => {
    answerWith({
      "input.drag": { ok: false, error: { code: "SIDEKICK_TAKEOVER_REQUIRED", message: "the user denied it" } },
    });
    const tool = createNodesTool();
    const drag = { action: "input_drag", window: "331942", from: { x: 1, y: 2 }, to: { x: 3, y: 4 } };

    await expect(tool.execute("call-1", drag)).rejects.toThrow(
      "this action needs the foreground; ask the user to allow it once in Sidekick (or turn on auto takeover)",
    );

    answerWith({ "input.drag": { ok: false, error: { code: "SIDEKICK_BACKGROUND_UNAVAILABLE" } } });
    await expect(tool.execute("call-2", drag)).rejects.toThrow("does not take background input for that action");

    answerWith({ "input.drag": { action: "input.drag", effect: "suspected_noop", route: "global_input" } });
    await expect(tool.execute("call-3", drag)).rejects.toThrow("could not confirm the action took effect");
  });

  it("verifies one predicate and answers with the status line", async () => {
    answerWith({ "ui.verify": { status: "satisfied" } });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", {
      action: "ui_verify",
      window: "331942",
      valueEquals: { label: "Text editor", value: "hello" },
      verifyTimeoutMs: 2000,
    });

    expect(invokedWith("ui.verify")).toMatchObject({
      params: {
        window: 331_942,
        predicate: { kind: "element_value_equals", label: "Text editor", value: "hello" },
        timeoutMs: 2000,
      },
    });
    expect(result?.content).toEqual([{ type: "text", text: 'satisfied: "Text editor" reads "hello".' }]);
  });

  it("sends the model to look when a verify comes back unsatisfied", async () => {
    answerWith({ "ui.verify": { status: "unsatisfied", reason: 'reads ""' } });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", {
      action: "ui_verify",
      window: "331942",
      exists: { role: "Button", label: "Save" },
    });

    expect(result?.content?.[0]).toMatchObject({
      text: 'not satisfied: nothing in the window matches Button "Save" (reads ""); the action has not taken effect or it is named differently, snapshot the window to see what is there.',
    });
  });

  it("names Change things in a mode refusal, and the mode the picker is actually on", async () => {
    // A click needs the mode that changes things; the snapshot below it does
    // not, which is why the two refusals do not name the same mode.
    nodeUtilsMocks.listNodes.mockResolvedValue([sidekickPc("observe")]);
    answerWith({ "input.click": { ok: false, error: { code: "SIDEKICK_MODE_REFUSED" } } });
    const tool = createNodesTool();

    await expect(tool.execute("call-1", { action: "input_click", window: "331942", x: 10, y: 20 })).rejects.toThrow(
      "the user's Sidekick is in Observe only; this needs Change things or higher; ask the user to raise it, do not retry",
    );
  });

  it("asks only for Observe only when a snapshot is refused, since reading a window changes nothing", async () => {
    nodeUtilsMocks.listNodes.mockResolvedValue([sidekickPc("off")]);
    answerWith({ "ui.snapshot": { ok: false, error: { code: "SIDEKICK_MODE_REFUSED" } } });
    const tool = createNodesTool();

    await expect(tool.execute("call-1", { action: "ui_snapshot", window: "331942" })).rejects.toThrow(
      "the user's Sidekick is in Off; this needs Observe only or higher; ask the user to raise it, do not retry",
    );
  });

  it("asks for the foreground rather than retrying when a takeover is required", async () => {
    answerWith({
      "input.click": { ok: false, error: { code: "SIDEKICK_TAKEOVER_REQUIRED", message: "the user denied it" } },
    });
    const tool = createNodesTool();

    await expect(
      tool.execute("call-1", { action: "input_click", window: "331942", element: "e2", foreground: true }),
    ).rejects.toThrow(
      "this action needs the foreground; ask the user to allow it once in Sidekick (or turn on auto takeover), then retry with foreground: true (the user denied it)",
    );
  });

  it("waits when the user has taken control", async () => {
    answerWith({ "input.type": { ok: false, error: { code: "SIDEKICK_PAUSED_BY_USER" } } });
    const tool = createNodesTool();

    await expect(
      tool.execute("call-1", { action: "input_type", window: "331942", element: "e1", text: "hi" }),
    ).rejects.toThrow("the user has taken control; wait for them to hand back");
  });

  it("snapshots again after a hand-back and for a stale token", async () => {
    answerWith({ "input.key": { ok: false, error: { code: "SIDEKICK_REOBSERVE_REQUIRED" } } });
    const tool = createNodesTool();
    await expect(tool.execute("call-1", { action: "input_key", window: "331942", keys: "return" })).rejects.toThrow(
      "snapshot the window again before acting",
    );

    answerWith({ "input.click": { ok: false, error: { code: "SIDEKICK_STALE_ELEMENT" } } });
    await expect(tool.execute("call-2", { action: "input_click", window: "331942", element: "e2" })).rejects.toThrow(
      "snapshot again, the element token is stale",
    );
  });

  it("offers the foreground when a window will not take background input", async () => {
    answerWith({ "input.scroll": { ok: false, error: { code: "SIDEKICK_BACKGROUND_UNAVAILABLE" } } });
    const tool = createNodesTool();

    await expect(tool.execute("call-1", { action: "input_scroll", window: "331942", dy: 3 })).rejects.toThrow(
      "retry with foreground: true, which asks the user to allow it once",
    );
  });

  it("does not offer the foreground again when a foreground key was the thing refused", async () => {
    answerWith({
      "input.key": {
        ok: false,
        error: { code: "SIDEKICK_BACKGROUND_UNAVAILABLE", message: "this app exposes no accelerator for that hotkey" },
      },
    });
    const tool = createNodesTool();

    const refused = tool.execute("call-1", { action: "input_key", window: "331942", keys: "ctrl+a", foreground: true });

    await expect(refused).rejects.toThrow("did not take that input even in the foreground");
    await expect(refused).rejects.not.toThrow("retry with foreground");
  });

  it("keeps that rule when the refusal arrives as a thrown gateway error, which is how it arrives live", async () => {
    gatewayMocks.callGatewayTool.mockRejectedValue(
      new Error(
        "node.invoke failed: SIDEKICK_BACKGROUND_UNAVAILABLE (this app exposes no accelerator for that hotkey)",
      ),
    );
    const tool = createNodesTool();

    const refused = tool.execute("call-1", { action: "input_key", window: "331942", keys: "ctrl+a", foreground: true });

    await expect(refused).rejects.toThrow("did not take that input even in the foreground");
    await expect(refused).rejects.not.toThrow("retry with foreground");
  });

  it("reads a control refusal out of a thrown gateway error too", async () => {
    gatewayMocks.callGatewayTool.mockRejectedValue(new Error("node.invoke failed: SIDEKICK_PAUSED_BY_USER"));
    const tool = createNodesTool();

    await expect(tool.execute("call-1", { action: "ui_snapshot", window: "331942" })).rejects.toThrow(
      "the user has taken control; wait for them to hand back",
    );
  });

  it("refuses to report an action the computer says it suspects did nothing", async () => {
    answerWith({
      "input.click": {
        action: "input.click",
        effect: "suspected_noop",
        route: "synthetic_events",
        target: { kind: "window", id: 331_942 },
      },
    });
    const tool = createNodesTool();

    await expect(tool.execute("call-1", { action: "input_click", window: "331942", element: "e2" })).rejects.toThrow(
      "Sidekick could not confirm the action took effect (suspected_noop, over synthetic_events)",
    );
  });

  it("says so when the computer is too old to click, and never invokes it", async () => {
    nodeUtilsMocks.resolveNode.mockResolvedValueOnce({
      nodeId: "pc-1",
      commands: ["screen.capture", "screen.displays", "windows.list"],
    });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", {
      action: "input_click",
      node: "pc-1",
      window: "331942",
      element: "e2",
    });

    expect(result?.content).toEqual([
      {
        type: "text",
        text: "this computer does not offer clicking, typing and scrolling; it may be an older Sidekick or a headless node",
      },
    ]);
    expect(gatewayMocks.callGatewayTool).not.toHaveBeenCalled();
  });

  // The probe on mai: ui_snapshot worked, ui_verify was refused seconds later
  // with "does not offer reading the elements of a window", which contradicted
  // the snapshot the model was holding and named no way forward. The companion
  // here is exactly that one -- every element verb but ui.verify.
  it("names ui.verify and a way round when a computer that snapshots cannot verify", async () => {
    const olderSidekick = { ...sidekickPc(), commands: CONTROL_COMMANDS.filter((command) => command !== "ui.verify") };
    // Not `once`: the control below must reach the SAME companion, or it would
    // prove a snapshot on a node that declared nothing rather than on this one.
    nodeUtilsMocks.resolveNode.mockResolvedValue(olderSidekick);
    nodeUtilsMocks.listNodes.mockResolvedValue([olderSidekick]);
    answerWith({ "ui.snapshot": SNAPSHOT_PAYLOAD });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", {
      action: "ui_verify",
      node: "pc-1",
      window: "331942",
      exists: { role: "Button", label: "Save" },
    });

    expect(result?.content).toEqual([
      {
        type: "text",
        text: "this computer does not offer checking what a window shows (ui.verify); it may be an older Sidekick; confirm with ui_snapshot or screen_capture instead",
      },
    ]);
    expect(gatewayMocks.callGatewayTool).not.toHaveBeenCalled();

    // The control: the same companion still snapshots, so the refusal above is
    // about ui.verify and not about the window or the computer.
    const snapshot = await tool.execute("call-2", { action: "ui_snapshot", node: "pc-1", window: "331942" });
    const snapshotText = snapshot?.content?.[0];
    expect(snapshotText && "text" in snapshotText ? snapshotText.text : "").toContain("Untitled - Notepad");
  });

  // The same companion, with no node named: the picker answered "no connected
  // computer serves ui.verify; ask the user to connect Sidekick and set a
  // mode", about a computer that was connected, in Change things, and answering
  // everything else.
  it("names the attached computer, not the mode switch, when it is too old to verify", async () => {
    const olderSidekick = { ...sidekickPc(), commands: CONTROL_COMMANDS.filter((command) => command !== "ui.verify") };
    nodeUtilsMocks.listNodes.mockResolvedValue([olderSidekick]);
    const tool = createNodesTool();

    await expect(
      tool.execute("call-1", { action: "ui_verify", window: "331942", exists: { role: "Button", label: "Save" } }),
    ).rejects.toThrow(
      "Frank's PC is connected but does not offer checking what a window shows (ui.verify); " +
        "it may be an older Sidekick; confirm with ui_snapshot or screen_capture instead",
    );
    expect(gatewayMocks.callGatewayTool).not.toHaveBeenCalled();
  });

  // The control for the two above: nothing attached is still the one case the
  // old sentence was right about.
  it("still asks for Sidekick when nothing is attached at all", async () => {
    nodeUtilsMocks.listNodes.mockResolvedValue([]);
    const tool = createNodesTool();

    await expect(
      tool.execute("call-1", { action: "ui_verify", window: "331942", exists: { role: "Button", label: "Save" } }),
    ).rejects.toThrow("no connected computer serves ui.verify; ask the user to connect Sidekick and set a mode");
  });

  it("still blames the older companion generically for a verb with no way round", async () => {
    nodeUtilsMocks.resolveNode.mockResolvedValueOnce({
      nodeId: "pc-1",
      commands: CONTROL_COMMANDS.filter((command) => command !== "ui.snapshot"),
    });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", { action: "ui_snapshot", node: "pc-1", window: "331942" });

    expect(result?.content).toEqual([
      {
        type: "text",
        text: "this computer does not offer reading the elements of a window; it may be an older Sidekick or a headless node",
      },
    ]);
    expect(gatewayMocks.callGatewayTool).not.toHaveBeenCalled();
  });

  it("refuses a malformed click before it costs a listing on somebody's computer", async () => {
    const tool = createNodesTool();

    await expect(tool.execute("call-1", { action: "input_click", window: "notepad" })).rejects.toThrow(
      "input_click needs element (a token from ui_snapshot) or x and y in window pixels",
    );
    expect(gatewayMocks.callGatewayTool).not.toHaveBeenCalled();
  });

  it("refuses to guess which computer to act on", async () => {
    nodeUtilsMocks.listNodes.mockResolvedValue([
      sidekickPc(),
      { ...sidekickPc(), nodeId: "mac-1", displayName: "Ada's Mac" },
    ]);
    const tool = createNodesTool();

    await expect(tool.execute("call-1", { action: "ui_snapshot", window: "331942" })).rejects.toThrow(
      /2 computers can run ui\.snapshot \(Frank's PC, Ada's Mac\); pass node/,
    );
  });

  // Three calls on one step is three model turns, and the model turns are the
  // seconds. The tool makes the other two itself and hands back one result.
  it("clicks, checks and snapshots in one call", async () => {
    answerWith({
      "input.click": {
        action: "input.click",
        effect: "unverifiable",
        route: "accessibility",
        mode: "background",
        target: { kind: "window", id: 331_942, title: "Untitled - Notepad", element: "e2" },
      },
      "ui.verify": { status: "satisfied" },
      "ui.snapshot": SNAPSHOT_PAYLOAD,
    });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", {
      action: "input_click",
      window: "331942",
      element: "e2",
      exists: { role: "Button", label: "Save" },
      verifyTimeoutMs: 1500,
      snapshotAfter: true,
      query: "Save",
    });

    expect(invokedCommands()).toEqual(["input.click", "ui.verify", "ui.snapshot"]);
    expect(invokedWith("ui.verify")).toMatchObject({
      params: {
        window: 331_942,
        predicate: { kind: "element_exists", role: "Button", label: "Save" },
        timeoutMs: 1500,
      },
    });
    expect(invokedWith("ui.snapshot")).toMatchObject({ params: { window: 331_942, query: "Save" } });
    expect(resultText(result)).toBe(
      [
        'input.click delivered via accessibility (unverifiable) on window 331942 "Untitled - Notepad" (element e2), background; check satisfied: Button "Save" is there.',
        "",
        'window 331942 "Untitled - Notepad" (Notepad.exe), snapshot snap-9f2: 2 elements.',
        "",
        "index  role      label        value  token",
        "1      Document  Text editor  hello  e1",
        "4      Button    Add New Tab         e2",
      ].join("\n"),
    );
    expect(result?.details).toMatchObject({
      action: "input.click",
      check: { status: "satisfied", predicate: { kind: "element_exists", label: "Save" } },
      snapshot: { snapshotId: "snap-9f2" },
      timings: [{ leg: "action" }, { leg: "check" }, { leg: "snapshot" }],
    });
  });

  // The state matters MOST when the check says no: that is the call where the
  // agent has to decide what happened, and it should not need another turn.
  it("snapshots whatever the check said, and points the check at that table", async () => {
    answerWith({
      "input.click": { action: "input.click", effect: "unverifiable", route: "accessibility" },
      "ui.verify": { status: "unsatisfied", reason: 'reads ""' },
      "ui.snapshot": SNAPSHOT_PAYLOAD,
    });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", {
      action: "input_click",
      window: "331942",
      element: "e2",
      valueEquals: { label: "Text editor", value: "hello" },
      snapshotAfter: true,
    });

    expect(invokedCommands()).toEqual(["input.click", "ui.verify", "ui.snapshot"]);
    expect(resultText(result)).toContain(
      'check not satisfied: "Text editor" reads "hello" (reads ""); the action has not taken effect, the snapshot below is what is there.',
    );
    expect(resultText(result)).toContain("index  role      label");
    expect(resultText(result)).not.toContain("try again");
  });

  it("keeps unknown a third answer rather than folding it into no", async () => {
    answerWith({
      "input.key": { action: "input.key", effect: "unverifiable", route: "synthetic_events" },
      "ui.verify": { status: "unknown", reason: "the window went away" },
    });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", {
      action: "input_key",
      window: "331942",
      keys: "ctrl+s",
      exists: { role: "Button", label: "Save" },
    });

    expect(resultText(result)).toBe(
      "input.key delivered via synthetic_events (unverifiable) on the window; " +
        'check could not tell whether Button "Save" is there (the window went away); snapshot the window and read it yourself.',
    );
    expect(resultText(result)).not.toContain("try again");
  });

  it("sends no follow-up when the action itself was refused or undelivered", async () => {
    answerWith({ "input.click": { ok: false, error: { code: "SIDEKICK_STALE_ELEMENT" } } });
    const tool = createNodesTool();
    const click = {
      action: "input_click",
      window: "331942",
      element: "e2",
      exists: { role: "Button", label: "Save" },
      snapshotAfter: true,
    };

    await expect(tool.execute("call-1", click)).rejects.toThrow("snapshot again, the element token is stale");
    expect(invokedCommands()).toEqual(["input.click"]);

    answerWith({ "input.click": { action: "input.click", effect: "suspected_noop", route: "synthetic_events" } });
    await expect(tool.execute("call-2", click)).rejects.toThrow("could not confirm the action took effect");
    expect(invokedCommands()).toEqual(["input.click", "input.click"]);
  });

  // The whole point of building the check first: a check the tool cannot make
  // sense of must never leave a click delivered and unchecked.
  it("refuses a malformed check before anything reaches the computer", async () => {
    const tool = createNodesTool();
    const click = { action: "input_click", window: "331942", element: "e2" };

    await expect(
      tool.execute("call-1", { ...click, exists: { role: "Button" }, enabled: { label: "Save" } }),
    ).rejects.toThrow("ui_verify takes one of exists, valueEquals, enabled or selected, not several");
    await expect(tool.execute("call-2", { ...click, exists: {} })).rejects.toThrow("ui_verify needs role or label");
    await expect(tool.execute("call-3", { ...click, exists: "Save" })).rejects.toThrow(
      "ui_verify exists takes an object",
    );
    expect(gatewayMocks.callGatewayTool).not.toHaveBeenCalled();
  });

  // Save closed the window, so the snapshot after it had nothing to read. The
  // click landed; an error here would invite a second press on a button that
  // already worked, which is how one click becomes two orders.
  it("does not fail the call when a follow-up fails, and never says press again", async () => {
    answerWith({
      "input.click": {
        action: "input.click",
        effect: "unverifiable",
        route: "accessibility",
        target: { kind: "window", id: 331_942, element: "e7" },
      },
      "ui.snapshot": { ok: false, error: { code: "SIDEKICK_TARGET_NOT_FOUND", message: "window 331942 is gone" } },
    });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", {
      action: "input_click",
      window: "331942",
      element: "e7",
      snapshotAfter: true,
    });

    expect(resultText(result)).toBe(
      [
        "input.click delivered via accessibility (unverifiable) on window 331942 (element e7).",
        "",
        "the snapshot could not be taken (that display or window is not there any more (window 331942 is gone); " +
          "list displays or windows again and pick from what comes back); the action was delivered, so look again " +
          "rather than sending it a second time.",
      ].join("\n"),
    );
    expect(resultText(result)).not.toContain("try again");
    expect(result?.details).toMatchObject({ action: "input.click", snapshotUnrun: expect.any(String) });
  });

  // The companion this shipped against may have no ui.verify at all: it is the
  // one verb an older Sidekick lacks while everything round it works. The
  // check is lost, the click is not, and the snapshot still runs.
  it("carries on when the computer is too old to run the check", async () => {
    const olderSidekick = { ...sidekickPc(), commands: CONTROL_COMMANDS.filter((command) => command !== "ui.verify") };
    nodeUtilsMocks.resolveNode.mockResolvedValue(olderSidekick);
    nodeUtilsMocks.listNodes.mockResolvedValue([olderSidekick]);
    answerWith({
      "input.click": { action: "input.click", effect: "unverifiable", route: "accessibility" },
      "ui.snapshot": SNAPSHOT_PAYLOAD,
    });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", {
      action: "input_click",
      window: "331942",
      element: "e2",
      exists: { role: "Button", label: "Save" },
      snapshotAfter: true,
    });

    expect(invokedCommands()).toEqual(["input.click", "ui.snapshot"]);
    expect(resultText(result)).toContain(
      "the check could not be run (this computer does not offer checking what a window shows (ui.verify); " +
        "it may be an older Sidekick; confirm with ui_snapshot or screen_capture instead); the action was delivered, " +
        "so look again rather than sending it a second time.",
    );
    expect(resultText(result)).toContain("index  role      label");
  });

  it("says nothing about milliseconds below the threshold and one sentence at it", async () => {
    answerWith({ "ui.snapshot": SNAPSHOT_PAYLOAD }, { "ui.snapshot": 2999 });
    const tool = createNodesTool();

    const quick = await tool.execute("call-1", { action: "ui_snapshot", window: "331942" });
    expect(resultText(quick)).not.toContain(" s;");
    expect(quick?.details).toMatchObject({ timings: [{ leg: "snapshot", gatewayMs: 2999 }] });

    clock = 0;
    answerWith({ "ui.snapshot": SNAPSHOT_PAYLOAD }, { "ui.snapshot": 3000 });
    const slow = await tool.execute("call-2", { action: "ui_snapshot", window: "331942" });
    expect(resultText(slow).endsWith("the snapshot took 3.0 s end to end; pass query to narrow it.")).toBe(true);
  });

  it("quotes the computer's own number when it reports one", async () => {
    answerWith({ "ui.snapshot": { ...SNAPSHOT_PAYLOAD, tookMs: 6200 } }, { "ui.snapshot": 6400 });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", { action: "ui_snapshot", window: "331942" });

    expect(resultText(result).endsWith("the snapshot took 6.2 s on that computer; pass query to narrow it.")).toBe(
      true,
    );
    expect(result?.details).toMatchObject({ timings: [{ leg: "snapshot", gatewayMs: 6400, companionMs: 6200 }] });
  });

  it("calls a plain verify that ran out its wait a wait, not a slowness", async () => {
    answerWith({ "ui.verify": { status: "unsatisfied" } }, { "ui.verify": 5000 });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", {
      action: "ui_verify",
      window: "331942",
      exists: { role: "Button", label: "Save" },
      verifyTimeoutMs: 5000,
    });

    expect(resultText(result)).toContain("the check waited 5.0 s end to end; lower verifyTimeoutMs when a shorter");
    expect(resultText(result)).not.toContain("slow");
  });

  // A takeover prompt somebody left standing is their time, not the computer's,
  // and calling it slow would send an agent working round a machine that
  // answered in a fifth of a second.
  it("takes the person's wait off the action before deciding it was slow", async () => {
    answerWith(
      {
        "input.click": {
          action: "input.click",
          effect: "unverifiable",
          route: "global_input",
          mode: "foreground",
          acquired: true,
          tookMs: 21_200,
          waitedForPersonMs: 20_000,
        },
      },
      { "input.click": 21_400 },
    );
    const tool = createNodesTool();

    const result = await tool.execute("call-1", {
      action: "input_click",
      window: "331942",
      element: "e2",
      foreground: true,
    });

    expect(resultText(result)).not.toContain("slow to act");
    expect(result?.details).toMatchObject({
      timings: [{ leg: "action", gatewayMs: 21_400, companionMs: 21_200, waitedForPersonMs: 20_000 }],
    });
  });

  it("still calls the computer slow once the person's wait is taken off", async () => {
    answerWith(
      {
        "input.click": {
          action: "input.click",
          effect: "unverifiable",
          route: "global_input",
          tookMs: 24_200,
          waitedForPersonMs: 20_000,
        },
      },
      { "input.click": 24_400 },
    );
    const tool = createNodesTool();

    const result = await tool.execute("call-1", {
      action: "input_click",
      window: "331942",
      element: "e2",
      foreground: true,
    });

    expect(resultText(result)).toContain("input.click took 4.2 s on that computer; that computer is slow to act");
  });

  // Nobody can hold a token for a step they have not taken yet, which is why a
  // sequence needs this and why step 1 still started every call with a look.
  it("finds the element by name, acts on it, and names the token it used", async () => {
    answerWith({
      "ui.snapshot": [SAVE_LOOKUP, SAVED_SNAPSHOT],
      "input.click": SAVE_CLICK,
      "ui.verify": { status: "satisfied" },
    });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", {
      action: "input_click",
      window: "331942",
      find: { role: "Button", label: "Save" },
      exists: { role: "Button", label: "Saved" },
      snapshotAfter: true,
      query: "Saved",
    });

    // The lookup goes out scoped by the label and with the lookup's own cap,
    // which is nothing to do with what the table below shows.
    expect(invokedCommands()).toEqual(["ui.snapshot", "input.click", "ui.verify", "ui.snapshot"]);
    expect(everyInvokeOf("ui.snapshot")[0]).toMatchObject({
      params: { window: 331_942, query: "Save", maxElements: 500 },
    });
    expect(invokedWith("input.click")).toMatchObject({ params: { window: 331_942, element: "s00000002:4" } });
    expect(everyInvokeOf("ui.snapshot")[1]).toMatchObject({ params: { window: 331_942, query: "Saved" } });
    expect(resultText(result)).toBe(
      [
        'found Button "Save" (s00000002:4); input.click delivered via accessibility (unverifiable) on window 331942 ' +
          '"Report - Word" (element s00000002:4), background; check satisfied: Button "Saved" is there.',
        "",
        'window 331942 "Report - Word" (WINWORD.EXE), snapshot s00000003: 1 element.',
        "",
        "index  role    label  value  token",
        "4      Button  Saved         s00000003:4",
      ].join("\n"),
    );
    expect(result?.details).toMatchObject({
      found: { token: "s00000002:4", role: "Button", label: "Save" },
      timings: [{ leg: "find" }, { leg: "action" }, { leg: "check" }, { leg: "snapshot" }],
    });
  });

  // The window the dialog sits in matched the label too, because the
  // companion's query returns the ancestors of what it found.
  it("takes the exact label over the substring, and over the ancestor above it", async () => {
    answerWith({ "ui.snapshot": SAVE_LOOKUP, "input.click": SAVE_CLICK });
    const tool = createNodesTool();

    await tool.execute("call-1", { action: "input_click", window: "331942", find: { label: "Save" } });

    expect(invokedWith("input.click")).toMatchObject({ params: { element: "s00000002:4" } });
  });

  it("takes a lone substring match, and filters on the role whatever its case", async () => {
    answerWith({ "ui.snapshot": SAVE_MENU, "input.type": { ...CONFIRMED_TYPE, action: "input.type" } });
    const tool = createNodesTool();

    await tool.execute("call-1", {
      action: "input_type",
      window: "331942",
      find: { role: "menuitem", label: "Save" },
      text: "hi",
    });

    expect(invokedWith("input.type")).toMatchObject({ params: { element: "s00000002:9", text: "hi" } });
  });

  // A Mac text area's label IS its text, so a label read before the typing
  // matches nothing after it. The role names it instead, and with no label
  // there is nothing to scope the lookup by: the whole window comes back,
  // capped, and the tool's own role filter is what finds the one editor.
  it("finds by role alone, and sends the lookup without a query", async () => {
    answerWith({ "ui.snapshot": TEXTEDIT_LOOKUP, "input.type": TEXTEDIT_TYPE });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", {
      action: "input_type",
      window: "77",
      find: { role: "AXTextArea" },
      text: "finding three",
    });

    expect(invokedCommands()).toEqual(["ui.snapshot", "input.type"]);
    expect(invokedWith("ui.snapshot")?.params).toEqual({ window: 77, maxElements: 500 });
    expect(invokedWith("input.type")).toMatchObject({
      params: { window: 77, element: "s00000008:3", text: "finding three" },
    });
    expect(resultText(result)).toContain('found AXTextArea "finding two" (s00000008:3)');
    expect(result?.details).toMatchObject({
      found: { token: "s00000008:3", role: "AXTextArea" },
      timings: [{ leg: "find" }, { leg: "action" }],
    });
  });

  it("refuses a role that names two elements, and sends no action", async () => {
    answerWith({ "ui.snapshot": TWO_TEXT_AREAS });
    const tool = createNodesTool();

    await expect(
      tool.execute("call-1", { action: "input_click", window: "77", find: { role: "AXTextArea" } }),
    ).rejects.toThrow(
      [
        "find AXTextArea matched 2 elements, so nothing was sent. Pass element with the token of the one you mean:",
        "",
        "role        label          token",
        "AXTextArea  finding two    s00000008:3",
        "AXTextArea  finding three  s00000008:4",
      ].join("\n"),
    );
    expect(invokedCommands()).toEqual(["ui.snapshot"]);
  });

  // Nothing is sent on a guess, so the refusal has to carry enough for the next
  // call to be right in one turn: what the lookup saw, with its tokens.
  it("refuses when nothing matched, and sends no action", async () => {
    answerWith({ "ui.snapshot": SAVE_LOOKUP });
    const tool = createNodesTool();

    await expect(
      tool.execute("call-1", { action: "input_click", window: "331942", find: { label: "Print" } }),
    ).rejects.toThrow(
      [
        'nothing matched find "Print" in window 331942 "Report - Word" (WINWORD.EXE), so nothing was sent.' +
          " The lookup returned 3 elements:",
        "",
        "role    label                    token",
        "Window  Save changes to Report?  s00000002:0",
        "Button  Save                     s00000002:4",
        "Button  Save as                  s00000002:7",
        "",
        "Act by element with one of those tokens, or ui_snapshot the window to read the rest.",
      ].join("\n"),
    );
    expect(invokedCommands()).toEqual(["ui.snapshot"]);
  });

  it("refuses when several matched, lists them with their tokens, and sends no action", async () => {
    answerWith({ "ui.snapshot": SAVE_MENU });
    const tool = createNodesTool();

    await expect(
      tool.execute("call-1", { action: "input_click", window: "331942", find: { label: "Save" } }),
    ).rejects.toThrow(
      [
        'find "Save" matched 2 elements, so nothing was sent. Pass element with the token of the one you mean:',
        "",
        "role      label     token",
        "Button    Save as   s00000002:7",
        "MenuItem  Save all  s00000002:9",
      ].join("\n"),
    );
    expect(invokedCommands()).toEqual(["ui.snapshot"]);
  });

  // The window redrew between the lookup and the click. The companion checks a
  // token before it delivers anything, so nothing happened and only the handle
  // was wrong: look again once, act again once.
  it("looks again and acts again once when the token went stale under it", async () => {
    answerWith({
      "ui.snapshot": [SAVE_LOOKUP, REDRAWN_LOOKUP],
      "input.click": [
        { ok: false, error: { code: "SIDEKICK_STALE_ELEMENT" } },
        { ...SAVE_CLICK, target: undefined },
      ],
    });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", {
      action: "input_click",
      window: "331942",
      find: { role: "Button", label: "Save" },
    });

    expect(invokedCommands()).toEqual(["ui.snapshot", "input.click", "ui.snapshot", "input.click"]);
    expect(everyInvokeOf("input.click").map((call) => (call.params as { element?: string }).element)).toEqual([
      "s00000002:4",
      "s00000005:4",
    ]);
    expect(resultText(result)).toContain('found Button "Save" (s00000005:4)');
    expect(result?.details).toMatchObject({ timings: [{ leg: "find" }, { leg: "find" }, { leg: "action" }] });
  });

  it("returns a second stale answer as the refusal it is", async () => {
    answerWith({
      "ui.snapshot": SAVE_LOOKUP,
      "input.click": { ok: false, error: { code: "SIDEKICK_STALE_ELEMENT" } },
    });
    const tool = createNodesTool();

    await expect(
      tool.execute("call-1", { action: "input_click", window: "331942", find: { role: "Button", label: "Save" } }),
    ).rejects.toThrow("snapshot again, the element token is stale");
    expect(invokedCommands()).toEqual(["ui.snapshot", "input.click", "ui.snapshot", "input.click"]);
  });

  // Every other refusal is the computer's answer, not a raced token, and
  // sending the action again is how one click becomes two orders.
  it("retries nothing else, whatever the refusal", async () => {
    answerWith({
      "ui.snapshot": SAVE_LOOKUP,
      "input.click": { ok: false, error: { code: "SIDEKICK_TAKEOVER_REQUIRED" } },
    });
    const tool = createNodesTool();

    await expect(
      tool.execute("call-1", { action: "input_click", window: "331942", find: { role: "Button", label: "Save" } }),
    ).rejects.toThrow("this action needs the foreground");
    expect(invokedCommands()).toEqual(["ui.snapshot", "input.click"]);
  });

  it("refuses an element named two ways, or named at all to a verb that has none", async () => {
    const tool = createNodesTool();
    const find = { label: "Save" };

    await expect(
      tool.execute("call-1", { action: "input_click", window: "331942", find, element: "e2" }),
    ).rejects.toThrow("pass find, element or x and y: one way of naming what to click");
    await expect(tool.execute("call-2", { action: "input_click", window: "331942", find, x: 4, y: 8 })).rejects.toThrow(
      "pass find, element or x and y",
    );
    await expect(
      tool.execute("call-3", { action: "input_type", window: "331942", find, element: "e1", text: "hi" }),
    ).rejects.toThrow("pass find or element: one way of naming what to type into");
    await expect(
      tool.execute("call-4", { action: "input_key", window: "331942", find, keys: "ctrl+s" }),
    ).rejects.toThrow("input_key presses keys at the window, so there is no element to find; pass keys instead");
    expect(gatewayMocks.callGatewayTool).not.toHaveBeenCalled();
  });

  it("names the lookup as its own slow leg, with the two cheaper ways of asking", async () => {
    answerWith({ "ui.snapshot": SAVE_LOOKUP, "input.click": SAVE_CLICK }, { "ui.snapshot": 4200 });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", {
      action: "input_click",
      window: "331942",
      find: { role: "Button", label: "Save" },
    });

    expect(resultText(result)).toContain(
      "finding the element took 4.2 s end to end; a more specific label costs less, and element costs nothing when a token is already in hand.",
    );
    expect(result?.details).toMatchObject({ timings: [{ leg: "find", gatewayMs: 4200 }, { leg: "action" }] });
  });

  // The call that asked for neither is the call this tool has always made, and
  // its result is unchanged down to the closing hint.
  it("leaves a plain click's result exactly as it was, with the timings beside it", async () => {
    answerWith({
      "input.click": {
        action: "input.click",
        effect: "unverifiable",
        route: "accessibility",
        mode: "background",
        target: { kind: "window", id: 331_942, title: "Untitled - Notepad", element: "e2" },
        evidence: "Performed UIA Invoke on [4]",
        pointerMoved: false,
      },
    });
    const tool = createNodesTool();

    const result = await tool.execute("call-1", { action: "input_click", window: "331942", element: "e2" });

    expect(invokedCommands()).toEqual(["input.click"]);
    expect(result?.content).toEqual([
      {
        type: "text",
        text: 'input.click delivered via accessibility (unverifiable) on window 331942 "Untitled - Notepad" (element e2), background, the pointer did not move, evidence Performed UIA Invoke on [4]; verify with ui_verify or ui_snapshot before relying on it.',
      },
    ]);
    expect(result?.details).toMatchObject({ action: "input.click", timings: [{ leg: "action", gatewayMs: 0 }] });
  });
});
