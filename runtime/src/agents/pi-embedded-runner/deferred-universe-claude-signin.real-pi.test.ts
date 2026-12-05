/**
 * The declared deferred universe over a Claude subscription sign-in, read
 * through the real pi Anthropic transport.
 *
 * On that route pi sends a tool whose name is one of Claude Code's under that
 * tool's casing: `read`, `write` and `edit` go out as `Read`, `Write` and
 * `Edit`. The run tool plan keeps the Player One spelling, so the payload
 * wrapper did not find those three in it, treated them as unplanned and left
 * them where pi put them. pi moves a tool from its immediate block to its
 * deferred tail when a `tools_load` result names it, so loading one of the
 * three changed the `tools` array and the prefix behind it was written again.
 * On mai a main chat on Claude Opus 5.5 rewrote 74k, 124k and 139k tokens of
 * prompt cache that way, once for each of the three (2026-11-12).
 *
 * The hand-written pi serialization in the other deferred-universe tests never
 * renames a tool, which is why none of them saw it. This one builds the payload
 * with the real `streamAnthropic` and a sign-in shaped key, behind the sign-in
 * wrapper a run installs, which renames `mcp_` tools of its own.
 *
 * The plan holds `read`, `write` and `edit` because those are the three Claude
 * Code names mai's registry has. It also holds `bash` and `task`, two more from
 * pi's table (`claudeCodeTools` in `api/anthropic-messages.js`), so the file pins
 * the whole class of renamed names and not the three of that run. A name pi's
 * table gains later is one more entry in `DEFERRED`.
 */

import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Message, Model, ToolResultMessage, Tool } from "@earendil-works/pi-ai";
import { streamAnthropic } from "@earendil-works/pi-ai/compat";
import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import anthropicSubscriptionPlugin from "../../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import cliproxyPlugin from "../../../extensions/cliproxy/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { createAnthropicOAuthPreambleWrapper } from "./anthropic-stream-wrappers.js";
import { createAnthropicNativeCacheControlWrapper } from "./proxy-stream-wrappers.js";
import { createRunToolPlan, withSessionLoads, type RunToolPlan, type RunToolPlanDrift } from "./run-tool-plan.js";

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, anthropicSubscriptionPlugin, cliproxyPlugin]);

const SIGN_IN_KEY = "sk-ant-oat01-fixture"; // secret-scan-ok: test fixture

const MODEL: Model<"anthropic-messages"> = {
  id: "claude-opus-5-5",
  name: "Claude Opus 5.5",
  api: "anthropic-messages",
  provider: "anthropic",
  baseUrl: "https://example.invalid",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 4_096,
};

const KERNEL = ["context_search", "tools_load", "skills_load"];
// Claude Code names (pi renames them on this route): read, write, edit, bash,
// task. Not renamed: exec, process, todo, web_search. Renamed by our own guard:
// mcp_lookup.
const DEFERRED = ["bash", "edit", "exec", "mcp_lookup", "process", "read", "task", "todo", "web_search", "write"];
const RENAMED_BY_PI = ["bash", "edit", "read", "task", "write"];

type WireTool = { name: string; defer_loading?: boolean; cache_control?: unknown };

/** What the payload wrapper's tripwire reported, over every request a test built. */
const drifts: RunToolPlanDrift[] = [];

// The plan is read right on this route, so no request below may trip the wire.
afterEach(() => {
  expect(drifts.splice(0)).toEqual([]);
});

function plan(): RunToolPlan {
  return createRunToolPlan({ kernel: KERNEL, deferred: DEFERRED, enabled: true, fingerprint: "fp-signin" });
}

/** What attempt.ts hands pi: the kernel, then the plan's deferred definitions in plan order. */
function contextTools(runPlan: RunToolPlan): Tool[] {
  return [...runPlan.kernel, ...runPlan.deferred].map((name) => ({
    name,
    description: `The ${name} tool.`,
    parameters: Type.Object({}),
  }));
}

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

function assistantCall(id: string, name: string, args: Record<string, unknown>): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "toolCall", id, name, arguments: args }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: MODEL.id,
    usage: { ...usage, cost },
    stopReason: "toolUse",
    timestamp: 2,
  };
}

function toolResult(id: string, toolName: string, addedToolNames?: string[]): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: id,
    toolName,
    content: [{ type: "text", text: "ok" }],
    ...(addedToolNames ? { addedToolNames } : {}),
    isError: false,
    timestamp: 3,
  };
}

/** The turn that loaded `names`: a `tools_load` call and the result that names them. */
function loadTurn(id: string, names: string[]): Message[] {
  return [assistantCall(id, "tools_load", { tools: names }), toolResult(id, "tools_load", names)];
}

/** A call of `name` whose result reveals nothing, as when a compaction dropped the load. */
function unrevealedCallTurn(id: string, name: string): Message[] {
  return [assistantCall(id, name, {}), toolResult(id, name)];
}

const FIRST_TURN: Message[] = [{ role: "user", content: "start", timestamp: 1 }];

/** The `tools` array of the request one wrapped transport call builds, as it would be sent. */
async function wireTools(
  extraParams: Record<string, unknown>,
  runPlan: RunToolPlan,
  messages: Message[],
): Promise<WireTool[]> {
  const transport: StreamFn = (model, context, options) =>
    streamAnthropic(model as Model<"anthropic-messages">, context, options as never);
  // The order extra-params.ts installs them: the sign-in wrapper nearer the
  // transport, the cache wrapper outside it.
  const wrapped = createAnthropicNativeCacheControlWrapper(
    createAnthropicOAuthPreambleWrapper(transport, { agentId: "main" }),
    extraParams,
    runPlan,
    (drift) => drifts.push(drift),
  );
  let captured: WireTool[] | undefined;
  const stream = await wrapped(
    MODEL,
    { systemPrompt: "A system prompt.", messages, tools: contextTools(runPlan) },
    {
      apiKey: SIGN_IN_KEY, // secret-scan-ok: test fixture
      onPayload: (payload) => {
        captured = structuredClone((payload as { tools: WireTool[] }).tools);
        // The request is built; stop before anything is sent.
        throw new Error("captured");
      },
    },
  );
  await stream.result();
  if (!captured) {
    throw new Error("no payload was built");
  }
  return captured;
}

const withoutBreakpoints = (tools: WireTool[]) => tools.map(({ cache_control: _breakpoint, ...rest }) => rest);
const breakpoints = (tools: WireTool[]) => tools.filter((tool) => tool.cache_control !== undefined).length;

// The two wrapper paths a run can take: pi's own markers left alone when the
// catalogue sets a generic cache retention (mai's case), and our own marker on
// the last kernel tool when it sets a native `cache_control`. On the first the
// breakpoint is pi's, on pi's last immediate tool, and moves when a load names
// that tool; the content before the message breakpoint does not.
const PATHS: Array<[string, Record<string, unknown>, boolean]> = [
  ["a generic cache retention", { cacheRetention: "short" }, false],
  ["a native cache_control", { cache_control: { type: "ephemeral", ttl: "1h" } }, true],
];

const LOADS = [...RENAMED_BY_PI, "mcp_lookup", "exec"];

describe.each(PATHS)("a tool loaded mid-run on a Claude sign-in, with %s", (_label, extraParams, ownBreakpoint) => {
  /** The array as the model and the cache see it; with our own breakpoint, the breakpoint too. */
  const seen = (tools: WireTool[]) => JSON.stringify(ownBreakpoint ? tools : withoutBreakpoints(tools));

  it("sends the sign-in route's spelling for the tools it renames (the control)", async () => {
    const tools = await wireTools(extraParams, plan(), FIRST_TURN);
    const names = tools.map((tool) => tool.name);

    // If either rename stopped, the rest of this file would pass for the wrong reason.
    for (const renamed of RENAMED_BY_PI) {
      expect(names).toContain(`${renamed[0].toUpperCase()}${renamed.slice(1)}`);
      expect(names).not.toContain(renamed);
    }
    expect(names).toContain("MCP_lookup");
    expect(names).not.toContain("mcp_lookup");
  });

  it("declares the renamed tools deferred, in their plan slot, behind the kernel", async () => {
    const tools = await wireTools(extraParams, plan(), FIRST_TURN);

    expect(tools.slice(0, KERNEL.length).map((tool) => tool.name)).toEqual(KERNEL);
    for (const tool of tools.slice(KERNEL.length)) {
      expect(tool.defer_loading).toBe(true);
    }
    expect(tools.slice(KERNEL.length).map((tool) => tool.name.toLowerCase())).toEqual(plan().deferred);
  });

  it.each(LOADS)("keeps the tools array byte-identical across a tools_load of %s", async (loaded) => {
    const before = await wireTools(extraParams, plan(), FIRST_TURN);
    const after = await wireTools(extraParams, plan(), [...FIRST_TURN, ...loadTurn("toolu_1", [loaded])]);

    // Order, names, schemas and defer_loading flags: everything the model and
    // the cache see of the tools.
    expect(seen(after)).toEqual(seen(before));
    // One breakpoint, as before.
    expect(breakpoints(before)).toBe(1);
    expect(breakpoints(after)).toBe(1);
    if (ownBreakpoint) {
      // Ours rides the last kernel tool, whatever is loaded.
      expect(before.findIndex((tool) => tool.cache_control !== undefined)).toBe(KERNEL.length - 1);
    }
  });

  it("keeps it byte-identical across the loads of the 2026-11-12 run, one after another", async () => {
    const first = await wireTools(extraParams, plan(), FIRST_TURN);
    const messages = [...FIRST_TURN];
    for (const [index, loaded] of ["read", "write", "edit"].entries()) {
      messages.push(...loadTurn(`toolu_${index}`, [loaded]));
      expect(seen(await wireTools(extraParams, plan(), messages))).toEqual(seen(first));
    }
  });

  it("keeps it byte-identical when one load names every tool pi renames", async () => {
    const before = await wireTools(extraParams, plan(), FIRST_TURN);
    const after = await wireTools(extraParams, plan(), [...FIRST_TURN, ...loadTurn("toolu_all", RENAMED_BY_PI)]);

    expect(seen(after)).toEqual(seen(before));
  });

  it("keeps a tool the session already held in full under its sign-in name, and still across a load", async () => {
    // A tool written to the row before the run, such as a reply tool a delivery
    // gave the session, is looked up by its Player One spelling.
    const held = withSessionLoads(plan(), ["read"]);
    const before = await wireTools(extraParams, held, FIRST_TURN);
    const after = await wireTools(extraParams, held, [...FIRST_TURN, ...loadTurn("toolu_1", ["exec"])]);

    for (const tools of [before, after]) {
      const read = tools.find((tool) => tool.name === "Read");
      expect(read).toBeDefined();
      expect(read?.defer_loading).toBeUndefined();
      expect(tools.find((tool) => tool.name === "Write")?.defer_loading).toBe(true);
    }
    expect(seen(after)).toEqual(seen(before));
  });

  it("leaves a tool the transcript calls and nothing reveals in full, as it does for any other tool", async () => {
    // A compaction that summarised the load away but kept a later call leaves
    // pi with the tool immediate. Forcing it back to defer_loading would hand
    // the model a call of a tool whose schema it cannot see. `read` is the
    // tool most likely to be in that state, and goes out as `Read`.
    const tools = await wireTools(extraParams, plan(), [...FIRST_TURN, ...unrevealedCallTurn("toolu_1", "read")]);

    expect(tools.find((tool) => tool.name === "Read")?.defer_loading).toBeUndefined();
    expect(tools.find((tool) => tool.name === "Write")?.defer_loading).toBe(true);
  });
});
