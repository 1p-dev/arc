import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveSystemEntryToolDisable } from "../engram/runtime-policy.js";
import type { SystemEntryType } from "../sessions/system-entry.js";

/**
 * A scheduled turn that parks on an exec approval must be able to finish its
 * work once the approval is granted.
 *
 * tenant-1a2b3c4e, 0.3.193, 21:52:36.807Z (full shakedown, abnormality N2): a cron
 * run asked for an approval, the scheduled turn correctly ended because a
 * scheduled run cannot answer an interactive one, the operator granted
 * allow-once, the gateway ran the command -- and the followup turn that resumed
 * the chat arrived with all twelve of its role tools stripped
 * (`tiered-tools-visibility: 12 loaded/role tool(s) requested but NOT
 * dispatchable this run`, count matching `[tools-visibility] force=12`
 * exactly). The second half of the task was never attempted, and a chat with
 * nobody to type into it has no other way back.
 *
 * The followup is the ONLY exec-approval entry that starts a turn: the
 * `requested` and `resolved` entries are transcript appends
 * (`appendSystemEntryInSessionLane`) and start nothing. So the classification of
 * the type in `ORDINARY_TOOL_CAPABLE_SYSTEM_ENTRY_TYPES` governs exactly this
 * turn, and it has to keep the session's own role-scoped surface -- the same
 * contract `exec-event` (a background command finished, resume the chat) and
 * `vault-approval` (a grant decided, resume the chat to retry) already carry.
 *
 * The chain is pinned rather than the constant: the emitter's delivered type is
 * read back and fed to the policy, so a rename on either side fails here.
 */

const sessionInputMocks = vi.hoisted(() => ({
  deliver: vi.fn(async (_params: unknown) => ({
    deliveryId: "delivery-1",
    status: "queued" as const,
  })),
}));

vi.mock("../plugins/runtime/index.js", () => ({
  createPluginRuntime: () => ({
    sessionInput: { deliver: sessionInputMocks.deliver },
  }),
}));

type DeliveredInput = { kind?: string; type?: SystemEntryType; text?: string };

async function deliverFollowup(
  result: Parameters<typeof import("./bash-tools.exec-approval-followup.js").sendExecApprovalFollowup>[0]["result"],
): Promise<DeliveredInput> {
  const { sendExecApprovalFollowup } = await import("./bash-tools.exec-approval-followup.js");
  await sendExecApprovalFollowup({
    approvalId: "approval-1",
    command: "player-one-vault import CRONPROBE",
    host: "gateway",
    sessionKey: "agent:main:cron:2ae5bc7c",
    result,
  });
  const call = sessionInputMocks.deliver.mock.calls.at(-1)?.[0] as { input?: DeliveredInput } | undefined;
  return call?.input ?? {};
}

describe("an exec approval's followup resumes the chat with its tools (N2)", () => {
  beforeEach(() => {
    sessionInputMocks.deliver.mockClear();
  });

  it("starts a turn whose type keeps an ordinary agent's role-scoped tools", async () => {
    const input = await deliverFollowup({ status: "completed", exitCode: 0, output: "ok" });

    // The emitter's own type, read back rather than restated.
    expect(input.kind).toBe("system");
    expect(input.type).toBe("exec-approval");

    // The load-bearing assertion. Before the fix this was `true`: the resumed
    // turn was built with no tools at all, so every force-loaded name was
    // dropped and reported as "Tool not found" if the model called it.
    expect(
      resolveSystemEntryToolDisable({
        agentId: "main",
        lane: undefined,
        inputType: input.type,
        inputDataKind: undefined,
        admission: undefined,
      }),
    ).toBeUndefined();
  });

  it("keeps the tools on a denied or failed approval too", async () => {
    for (const result of [
      { status: "denied", reason: "approval-denied" },
      { status: "failed", reason: "approval-timeout", timedOut: true },
    ] as const) {
      const input = await deliverFollowup(result);
      expect(input.type, result.status).toBe("exec-approval");
      expect(
        resolveSystemEntryToolDisable({
          agentId: "main",
          lane: undefined,
          inputType: input.type,
          inputDataKind: undefined,
          admission: undefined,
        }),
        result.status,
      ).toBeUndefined();
    }
  });

  it("still refuses Engram, and still leaves a passive notice tool-free", async () => {
    const input = await deliverFollowup({ status: "completed", exitCode: 0 });

    // Engram keeps its separate admission ceiling: the classification is not a
    // hole in it.
    expect(
      resolveSystemEntryToolDisable({
        agentId: "engram",
        lane: "engram",
        inputType: input.type,
        inputDataKind: undefined,
        admission: undefined,
      }),
    ).toBe(true);

    // The control that the assertion above can fail: a passive type answered
    // through the same call shape is still tool-free.
    expect(
      resolveSystemEntryToolDisable({
        agentId: "main",
        lane: undefined,
        inputType: "system-notice",
        inputDataKind: undefined,
        admission: undefined,
      }),
    ).toBe(true);
  });

  // The last link in the chain, which no unit can drive: `disableTools` (and
  // the bare `passthrough` relay) is what empties the attempt's coding tool
  // set, and the empty set is what the allow filter then reports as
  // undispatchable. Whitespace-tolerant so a formatter pass cannot turn this
  // into a false red.
  it("wires disableTools and passthrough to an empty attempt tool set", () => {
    const attempt = fs.readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), "pi-embedded-runner/run/attempt.ts"),
      "utf-8",
    );
    expect(attempt).toMatch(/const\s+isPassthroughAgent\s*=\s*sessionAgentId\s*===\s*FALLBACK_AGENT_ID\s*;/u);
    expect(attempt).toMatch(
      /const\s+skipCodingTools\s*=\s*(?:params\.disableTools\s*\|\|\s*isPassthroughAgent|isPassthroughAgent\s*\|\|\s*params\.disableTools)\s*;/u,
    );
    expect(attempt).toMatch(/const\s+toolsRaw\s*=\s*skipCodingTools\s*\?\s*\[\]/u);
    expect(attempt).toMatch(/const\s+toolsEnabled\s*=\s*!params\.disableTools\s*&&/u);
  });
});
