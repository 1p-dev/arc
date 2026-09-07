import { beforeEach, describe, expect, it, vi } from "vitest";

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
  listNodes: vi.fn(async () => [] as Array<{ nodeId: string; commands?: string[] }>),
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

function riderPc(mode = "control") {
  return {
    nodeId: "pc-1",
    displayName: "Frank's PC",
    connected: true,
    commands: CONTROL_COMMANDS,
    caps: [`rider.mode:${mode}`],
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

const CONFIRMED_TYPE = {
  action: "input.type",
  effect: "confirmed",
  route: "accessibility",
  mode: "background",
  target: { kind: "window", id: 331_942, title: "Untitled - Notepad", element: "e1" },
  evidence: "value_readback",
  pointerMoved: false,
};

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

function invokedWith(command: string): Record<string, unknown> | undefined {
  const call = gatewayMocks.callGatewayTool.mock.calls.find(
    (args) => (args[2] as { command?: string } | undefined)?.command === command,
  );
  return call?.[2] as Record<string, unknown> | undefined;
}

describe("createNodesTool Easy Rider control actions", () => {
  beforeEach(() => {
    gatewayMocks.callGatewayTool.mockReset();
    gatewayMocks.readGatewayCallOptions.mockReset();
    gatewayMocks.readGatewayCallOptions.mockReturnValue({});
    nodeUtilsMocks.listNodes.mockReset();
    nodeUtilsMocks.listNodes.mockResolvedValue([riderPc()]);
    nodeUtilsMocks.resolveNode.mockReset();
    nodeUtilsMocks.resolveNode.mockResolvedValue({ nodeId: "pc-1", commands: CONTROL_COMMANDS });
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

  it("drags one element onto another, through the points it was given", async () => {
    answerWith({ "input.drag": { action: "input.drag", effect: "unverifiable", route: "global_input" } });
    const tool = createNodesTool();

    await tool.execute("call-1", {
      action: "input_drag",
      window: "331942",
      fromElement: "e2",
      toElement: "e5",
      dragPath: [{ x: 200, y: 320 }],
      button: "right",
    });

    expect(invokedWith("input.drag")).toMatchObject({
      params: {
        window: 331_942,
        from: { element: "e2" },
        to: { element: "e5" },
        path: [{ x: 200, y: 320 }],
        button: "right",
      },
    });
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
    const noDrag = { ...riderPc(), commands: CONTROL_COMMANDS.filter((command) => command !== "input.drag") };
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
        text: "this computer does not offer dragging and drawing; it may be an older Easy Rider or a headless node",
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
      "input.drag": { ok: false, error: { code: "RIDER_TAKEOVER_REQUIRED", message: "the user denied it" } },
    });
    const tool = createNodesTool();
    const drag = { action: "input_drag", window: "331942", from: { x: 1, y: 2 }, to: { x: 3, y: 4 } };

    await expect(tool.execute("call-1", drag)).rejects.toThrow(
      "this action needs the foreground; ask the user to allow it once in Easy Rider (or turn on auto takeover)",
    );

    answerWith({ "input.drag": { ok: false, error: { code: "RIDER_BACKGROUND_UNAVAILABLE" } } });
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
      text: 'not satisfied: Button "Save" is there (reads ""); the action has not taken effect, snapshot the window to see what is there.',
    });
  });

  it("names Change things in a mode refusal, and the mode the picker is actually on", async () => {
    // A click needs the mode that changes things; the snapshot below it does
    // not, which is why the two refusals do not name the same mode.
    nodeUtilsMocks.listNodes.mockResolvedValue([riderPc("observe")]);
    answerWith({ "input.click": { ok: false, error: { code: "RIDER_MODE_REFUSED" } } });
    const tool = createNodesTool();

    await expect(tool.execute("call-1", { action: "input_click", window: "331942", x: 10, y: 20 })).rejects.toThrow(
      "the user's Easy Rider is in Observe only; this needs Change things or higher; ask the user to raise it, do not retry",
    );
  });

  it("asks only for Observe only when a snapshot is refused, since reading a window changes nothing", async () => {
    nodeUtilsMocks.listNodes.mockResolvedValue([riderPc("off")]);
    answerWith({ "ui.snapshot": { ok: false, error: { code: "RIDER_MODE_REFUSED" } } });
    const tool = createNodesTool();

    await expect(tool.execute("call-1", { action: "ui_snapshot", window: "331942" })).rejects.toThrow(
      "the user's Easy Rider is in Off; this needs Observe only or higher; ask the user to raise it, do not retry",
    );
  });

  it("asks for the foreground rather than retrying when a takeover is required", async () => {
    answerWith({
      "input.click": { ok: false, error: { code: "RIDER_TAKEOVER_REQUIRED", message: "the user denied it" } },
    });
    const tool = createNodesTool();

    await expect(
      tool.execute("call-1", { action: "input_click", window: "331942", element: "e2", foreground: true }),
    ).rejects.toThrow(
      "this action needs the foreground; ask the user to allow it once in Easy Rider (or turn on auto takeover), then retry with foreground: true (the user denied it)",
    );
  });

  it("waits when the user has taken control", async () => {
    answerWith({ "input.type": { ok: false, error: { code: "RIDER_PAUSED_BY_USER" } } });
    const tool = createNodesTool();

    await expect(
      tool.execute("call-1", { action: "input_type", window: "331942", element: "e1", text: "hi" }),
    ).rejects.toThrow("the user has taken control; wait for them to hand back");
  });

  it("snapshots again after a hand-back and for a stale token", async () => {
    answerWith({ "input.key": { ok: false, error: { code: "RIDER_REOBSERVE_REQUIRED" } } });
    const tool = createNodesTool();
    await expect(tool.execute("call-1", { action: "input_key", window: "331942", keys: "return" })).rejects.toThrow(
      "snapshot the window again before acting",
    );

    answerWith({ "input.click": { ok: false, error: { code: "RIDER_STALE_ELEMENT" } } });
    await expect(tool.execute("call-2", { action: "input_click", window: "331942", element: "e2" })).rejects.toThrow(
      "snapshot again, the element token is stale",
    );
  });

  it("offers the foreground when a window will not take background input", async () => {
    answerWith({ "input.scroll": { ok: false, error: { code: "RIDER_BACKGROUND_UNAVAILABLE" } } });
    const tool = createNodesTool();

    await expect(tool.execute("call-1", { action: "input_scroll", window: "331942", dy: 3 })).rejects.toThrow(
      "retry with foreground: true, which asks the user to allow it once",
    );
  });

  it("reads a control refusal out of a thrown gateway error too", async () => {
    gatewayMocks.callGatewayTool.mockRejectedValue(new Error("node.invoke failed: RIDER_PAUSED_BY_USER"));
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
      "Easy Rider could not confirm the action took effect (suspected_noop, over synthetic_events)",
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
        text: "this computer does not offer clicking, typing and scrolling; it may be an older Easy Rider or a headless node",
      },
    ]);
    expect(gatewayMocks.callGatewayTool).not.toHaveBeenCalled();
  });

  // The probe on mai: ui_snapshot worked, ui_verify was refused seconds later
  // with "does not offer reading the elements of a window", which contradicted
  // the snapshot the model was holding and named no way forward. The companion
  // here is exactly that one -- every element verb but ui.verify.
  it("names ui.verify and a way round when a computer that snapshots cannot verify", async () => {
    const olderRider = { ...riderPc(), commands: CONTROL_COMMANDS.filter((command) => command !== "ui.verify") };
    // Not `once`: the control below must reach the SAME companion, or it would
    // prove a snapshot on a node that declared nothing rather than on this one.
    nodeUtilsMocks.resolveNode.mockResolvedValue(olderRider);
    nodeUtilsMocks.listNodes.mockResolvedValue([olderRider]);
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
        text: "this computer does not offer checking what a window shows (ui.verify); it may be an older Easy Rider; confirm with ui_snapshot or screen_capture instead",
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
  // computer serves ui.verify; ask the user to connect Easy Rider and set a
  // mode", about a computer that was connected, in Change things, and answering
  // everything else.
  it("names the attached computer, not the mode switch, when it is too old to verify", async () => {
    const olderRider = { ...riderPc(), commands: CONTROL_COMMANDS.filter((command) => command !== "ui.verify") };
    nodeUtilsMocks.listNodes.mockResolvedValue([olderRider]);
    const tool = createNodesTool();

    await expect(
      tool.execute("call-1", { action: "ui_verify", window: "331942", exists: { role: "Button", label: "Save" } }),
    ).rejects.toThrow(
      "Frank's PC is connected but does not offer checking what a window shows (ui.verify); " +
        "it may be an older Easy Rider; confirm with ui_snapshot or screen_capture instead",
    );
    expect(gatewayMocks.callGatewayTool).not.toHaveBeenCalled();
  });

  // The control for the two above: nothing attached is still the one case the
  // old sentence was right about.
  it("still asks for Easy Rider when nothing is attached at all", async () => {
    nodeUtilsMocks.listNodes.mockResolvedValue([]);
    const tool = createNodesTool();

    await expect(
      tool.execute("call-1", { action: "ui_verify", window: "331942", exists: { role: "Button", label: "Save" } }),
    ).rejects.toThrow("no connected computer serves ui.verify; ask the user to connect Easy Rider and set a mode");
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
        text: "this computer does not offer reading the elements of a window; it may be an older Easy Rider or a headless node",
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
      riderPc(),
      { ...riderPc(), nodeId: "mac-1", displayName: "Ada's Mac" },
    ]);
    const tool = createNodesTool();

    await expect(tool.execute("call-1", { action: "ui_snapshot", window: "331942" })).rejects.toThrow(
      /2 computers can run ui\.snapshot \(Frank's PC, Ada's Mac\); pass node/,
    );
  });
});
