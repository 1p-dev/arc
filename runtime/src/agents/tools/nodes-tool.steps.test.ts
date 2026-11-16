/**
 * `input_steps` through the `nodes` tool, and the calls of one turn to the computer: one at a time in the order
 * the model sent them, and the inputs after one that failed not sent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SIDEKICK_INPUT_BATCHED_CAP,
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
  resolveNode: vi.fn(async () => ({ nodeId: "pc-1", commands: [] as string[] })),
  listNodes: vi.fn(async () => [] as Array<Record<string, unknown>>),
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

const { createNodesTool } = await import("./nodes-tool.js");
const { NOT_EXECUTED_TEXT, STOPPED_TEXT, orderDesktopCalls } = await import("./nodes-tool.order.js");

/** The tool as the run has it: its calls to the computer in order. */
const ordered = () => orderDesktopCalls(createNodesTool());

const CONTROL_COMMANDS = [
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

const PC = {
  nodeId: "pc-1",
  displayName: "Frank's PC",
  connected: true,
  commands: CONTROL_COMMANDS,
  caps: ["sidekick.mode:control", ...FEATURE_CAPS],
};

/** The same computer on a Sidekick from before 1.1.0, which advertises none of them. */
const OLDER_PC = { ...PC, caps: ["sidekick.mode:control"] };

const FORM = { id: 331_942, title: "Customer - CRM", process: "Crm.exe", pid: 7 };

const delivered = (action: string) => ({
  action,
  effect: "unverifiable",
  route: "accessibility",
  mode: "background",
  target: { kind: "window", id: 331_942, title: "Customer - CRM" },
});

const SNAPSHOT = {
  window: { id: 331_942, title: "Customer - CRM", process: "Crm.exe" },
  snapshotId: "s4",
  elements: [{ token: "s4:2", index: 2, role: "Edit", label: "First name" }],
};

type Invoke = { command: string; params: Record<string, unknown> };

/** Every node.invoke, in the order it reached the computer. */
let invoked: Invoke[] = [];
let inFlight = 0;
let mostInFlight = 0;

/** Answer each command, waiting `delayMs[element]` first so a slow call would finish last if calls overlapped. */
function answer(respond: (call: Invoke) => unknown, delayMs: Record<string, number> = {}) {
  gatewayMocks.callGatewayTool.mockImplementation(async (_method: string, _opts: unknown, args: unknown) => {
    const call = args as { command: string; params: Record<string, unknown> };
    invoked.push({ command: call.command, params: call.params });
    inFlight += 1;
    mostInFlight = Math.max(mostInFlight, inFlight);
    try {
      const element = call.params.element;
      const wait = (typeof element === "string" ? delayMs[element] : undefined) ?? 0;
      if (wait > 0) {
        await new Promise((done) => setTimeout(done, wait));
      }
      return { payload: respond(call) };
    } finally {
      inFlight -= 1;
    }
  });
}

const quiet = (call: Invoke): unknown =>
  call.command === "windows.list"
    ? { windows: [FORM] }
    : call.command === "ui.snapshot"
      ? SNAPSHOT
      : delivered(call.command);

function text(result: { content?: Array<{ type: string; text?: string }> }): string {
  const first = result.content?.[0];
  return first && "text" in first ? (first.text ?? "") : "";
}

describe("input_steps through the nodes tool", () => {
  beforeEach(() => {
    gatewayMocks.callGatewayTool.mockReset();
    nodeUtilsMocks.listNodes.mockReset();
    nodeUtilsMocks.listNodes.mockResolvedValue([PC]);
    nodeUtilsMocks.resolveNode.mockReset();
    nodeUtilsMocks.resolveNode.mockResolvedValue({ nodeId: "pc-1", commands: CONTROL_COMMANDS });
    invoked = [];
    inFlight = 0;
    mostInFlight = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("runs the list on the computer and answers one line a step", async () => {
    answer(quiet);
    const tool = ordered();
    const result = await tool.execute("call-1", {
      action: "input_steps",
      window: "331942",
      steps: [
        { kind: "type", element: "s4:2", text: "Ada" },
        { kind: "key", keys: "tab" },
        { kind: "click", find: { label: "First name" } },
      ],
    });

    expect(invoked.map((call) => call.command)).toEqual([
      "windows.list",
      "input.type",
      "windows.list",
      "input.key",
      "windows.list",
      "ui.snapshot",
      "input.click",
    ]);
    expect(invoked[5].params).toEqual({ window: 331_942, query: "First name", maxElements: 500 });
    expect(invoked[6].params).toEqual({ window: 331_942, element: "s4:2" });
    expect(text(result)).toContain("1. input.type delivered via accessibility (unverifiable)");
    expect(text(result)).toContain('3. found Edit "First name" (s4:2); input.click delivered');
    expect((result.details as { ok?: boolean }).ok).toBe(true);
  });

  // The connection's caps say whether its Sidekick takes replace (`nodes-sidekick-older.ts`): an older one would
  // type the text after the field's old value instead, so the list answers "update Sidekick" and sends no step.
  it("runs a replace step, batched, on a computer that advertises both, and sends nothing to an older Sidekick", async () => {
    const run = async (computer: typeof PC) => {
      nodeUtilsMocks.listNodes.mockResolvedValue([computer]);
      invoked = [];
      answer(quiet);
      return await ordered().execute("call-1", {
        action: "input_steps",
        window: "331942",
        steps: [
          { kind: "type", element: "s4:2", text: "Grace", replace: true },
          { kind: "key", keys: "tab" },
        ],
      });
    };

    const newer = await run(PC);
    expect(invoked.map((call) => [call.command, call.params])).toEqual([
      ["windows.list", {}],
      ["input.type", { window: 331_942, text: "Grace", replace: true, element: "s4:2", batched: true }],
      ["windows.list", {}],
      ["input.key", { window: 331_942, keys: "tab" }],
    ]);
    expect((newer.details as { ok?: boolean }).ok).toBe(true);

    const older = await run(OLDER_PC);
    expect(invoked).toEqual([]);
    expect(text(older)).toBe(
      "update Sidekick (1.1.0 or later) to set a field's value: the Sidekick on this computer does not take replace (it does not advertise sidekick.input:replace), so nothing was sent. Ask the user to update Sidekick on this computer; until then, select the old text with a foreground ctrl+a (cmd+a on a Mac) and type over it.",
    );
    expect(older.details).toMatchObject({ status: "unsupported", step: 1, param: "replace" });
  });

  it("runs a list on an older Sidekick as before, without batched", async () => {
    nodeUtilsMocks.listNodes.mockResolvedValue([OLDER_PC]);
    answer(quiet);
    const result = await ordered().execute("call-1", {
      action: "input_steps",
      window: "331942",
      steps: [
        { kind: "type", element: "s4:2", text: "Ada" },
        { kind: "key", keys: "tab" },
      ],
    });

    expect(invoked.filter((call) => call.command.startsWith("input.")).map((call) => call.params)).toEqual([
      { window: 331_942, text: "Ada", element: "s4:2" },
      { window: 331_942, keys: "tab" },
    ]);
    expect((result.details as { ok?: boolean }).ok).toBe(true);
  });

  it("sends nothing for a list with one malformed step", async () => {
    answer(quiet);
    const tool = ordered();
    await expect(
      tool.execute("call-1", {
        action: "input_steps",
        window: "331942",
        steps: [
          { kind: "click", element: "s4:2" },
          { kind: "type", text: "grace@example.com" },
        ],
      }),
    ).rejects.toThrow("input_steps steps[1]: say what to act on");
    expect(gatewayMocks.callGatewayTool).not.toHaveBeenCalled();
  });
});

describe("the calls of one turn to the computer", () => {
  beforeEach(() => {
    gatewayMocks.callGatewayTool.mockReset();
    nodeUtilsMocks.listNodes.mockReset();
    nodeUtilsMocks.listNodes.mockResolvedValue([PC]);
    invoked = [];
    inFlight = 0;
    mostInFlight = 0;
  });

  const click = (element: string) => ({ action: "input_click", window: "331942", element });

  it("run one at a time, in the order the model sent them", async () => {
    // The first click is the slowest: run side by side, it would land last. And finding the computer takes the
    // first call longest, so a queue entered after that lookup would take them in the wrong order.
    answer(quiet, { "s4:1": 40, "s4:2": 10 });
    const lookups = [30, 15, 0];
    nodeUtilsMocks.listNodes.mockImplementation(async () => {
      await new Promise((done) => setTimeout(done, lookups.shift() ?? 0));
      return [PC];
    });
    const tool = ordered();
    const turn = [click("s4:1"), click("s4:2"), click("s4:3")].map((args, index) =>
      tool.execute(`call-${index}`, args),
    );
    await Promise.all(turn);

    expect(invoked.map((call) => call.params.element)).toEqual(["s4:1", "s4:2", "s4:3"]);
    expect(mostInFlight).toBe(1);
  });

  it("send no input after the first that failed, still look, and start afresh next turn", async () => {
    answer((call) => {
      if (call.command === "input.click" && call.params.element === "s4:1") {
        throw new Error("SIDEKICK_ACTION_FAILED: the button is disabled");
      }
      return quiet(call);
    });
    const tool = ordered();
    const turn = [
      tool.execute("a", click("s4:1")),
      tool.execute("b", { action: "input_type", window: "331942", element: "s4:2", text: "Ada" }),
      tool.execute("c", { action: "ui_snapshot", window: "331942" }),
      tool.execute("d", click("s4:3")),
    ];
    const settled = await Promise.allSettled(turn);

    expect(settled[0]).toMatchObject({ status: "rejected" });
    expect(String((settled[0] as PromiseRejectedResult).reason)).toContain(
      "the action failed before anything was delivered",
    );
    for (const index of [1, 3]) {
      expect(settled[index]).toMatchObject({ status: "rejected" });
      expect((settled[index] as PromiseRejectedResult).reason.message).toBe(NOT_EXECUTED_TEXT);
    }
    expect(settled[2]).toMatchObject({ status: "fulfilled" });
    expect(invoked.map((call) => call.command)).toEqual(["input.click", "ui.snapshot"]);

    // The next turn's first call finds nothing in flight, so the failure is behind it.
    await tool.execute("e", click("s4:3"));
    expect(invoked.at(-1)?.params.element).toBe("s4:3");
  });

  it("are not sent once the run was stopped while they waited", async () => {
    let release = (): void => {};
    gatewayMocks.callGatewayTool.mockImplementation(async (_method: string, _opts: unknown, args: unknown) => {
      const call = args as { command: string; params: Record<string, unknown> };
      invoked.push({ command: call.command, params: call.params });
      if (call.params.element === "s4:1") {
        // The person is still answering a takeover prompt when they stop the run.
        await new Promise<void>((done) => {
          release = done;
        });
      }
      return { payload: delivered(call.command) };
    });
    const tool = ordered();
    const stop = new AbortController();
    const first = tool.execute("a", click("s4:1"), stop.signal);
    const second = tool.execute("b", click("s4:2"), stop.signal);
    await new Promise((done) => setTimeout(done, 10));
    stop.abort();
    release();
    await first;
    await expect(second).rejects.toThrow(STOPPED_TEXT);
    expect(invoked.map((call) => call.params.element)).toEqual(["s4:1"]);
  });

  it("send no input after one the computer does not offer", async () => {
    answer(quiet);
    const tool = ordered();
    // This computer never advertised input.click: that call is refused before anything is sent.
    nodeUtilsMocks.resolveNode.mockResolvedValueOnce({
      nodeId: "pc-1",
      commands: CONTROL_COMMANDS.filter((command) => command !== "input.click"),
    });
    const settled = await Promise.allSettled([
      tool.execute("a", { ...click("s4:1"), node: "pc-1" }),
      tool.execute("b", { action: "input_type", window: "331942", element: "s4:2", text: "Ada" }),
    ]);
    expect(settled[0]).toMatchObject({ status: "fulfilled" });
    expect((settled[1] as PromiseRejectedResult).reason.message).toBe(NOT_EXECUTED_TEXT);
    expect(invoked.some((call) => call.command.startsWith("input."))).toBe(false);
  });

  it("count a list that stopped as a failed input of its turn", async () => {
    // Another window of the app stands in front, so the list sends nothing and says why.
    answer((call) =>
      call.command === "windows.list"
        ? { windows: [{ id: 99, title: "Session expiring", process: "Crm.exe", pid: 7 }, FORM] }
        : quiet(call),
    );
    const tool = ordered();
    const settled = await Promise.allSettled([
      tool.execute("a", {
        action: "input_steps",
        window: "331942",
        steps: [{ kind: "type", element: "s4:2", text: "Ada" }],
      }),
      tool.execute("b", click("s4:3")),
    ]);

    expect(settled[0]).toMatchObject({ status: "fulfilled" });
    const first = (settled[0] as PromiseFulfilledResult<{ content?: Array<{ type: string; text?: string }> }>).value;
    expect(text(first)).toContain(
      'another window of this app, "Session expiring" (window 99), is in front of this one',
    );
    expect((settled[1] as PromiseRejectedResult).reason.message).toBe(NOT_EXECUTED_TEXT);
    expect(invoked.some((call) => call.command.startsWith("input."))).toBe(false);
  });
});
