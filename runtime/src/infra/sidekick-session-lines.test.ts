// What a chat's transcript says about the operator's Sidekick computers, and
// what brings it up to date (#810). The rules: a line is written only when it
// changes for that chat (its first turn, a connect, a disconnect, a change of
// access), one rollup key per computer, and nothing when the transcript already
// says what is true.

import { afterEach, describe, expect, it } from "vitest";
import { buildSystemEntryMessage } from "../sessions/system-entry.js";
import { listSidekickLineNodes, setSidekickPromptNodeSource, type SidekickLineNode } from "./sidekick-node-prompt.js";
import {
  isOperatorDeviceEntry,
  OPERATOR_DEVICE_ENTRY_PLACEHOLDER,
  planSidekickLineEntries,
  readLastSidekickStates,
  sidekickModeRollupKey,
  withoutOperatorDeviceEntries,
} from "./sidekick-session-lines.js";

afterEach(() => {
  setSidekickPromptNodeSource(null);
});

const PC: SidekickLineNode = {
  nodeId: "n-pc",
  computer: "Frank's PC",
  mode: "full-access",
  surface: "computer",
  line: "[Sidekick on Frank's PC: Full access, PowerShell 7]",
};
const MAC: SidekickLineNode = {
  nodeId: "n-mac",
  computer: "Frank's MacBook",
  mode: "observe",
  surface: "computer",
  line: "[Sidekick on Frank's MacBook: Observe only]",
};

/** A Sidekick entry as the runner or an announcement writes it. */
function sidekickEntry(nodeId: string, data: Record<string, unknown>, text = "x") {
  return buildSystemEntryMessage({
    type: "sidekick-mode-changed",
    text,
    rollupKey: sidekickModeRollupKey(nodeId),
    modelContextLimit: 1,
    data: { nodeId, ...data },
  });
}

/** What the planner wrote, as the transcript would hold it. */
function written(entries: ReturnType<typeof planSidekickLineEntries>) {
  return entries.map((entry) =>
    buildSystemEntryMessage({
      type: entry.type,
      text: entry.text,
      rollupKey: entry.rollupKey,
      modelContextLimit: entry.modelContextLimit,
      data: entry.data,
    }),
  );
}

const USER = { role: "user", content: "hello" };
const ASSISTANT = { role: "assistant", content: [{ type: "text", text: "hi" }] };

describe("planSidekickLineEntries", () => {
  it("writes one line per reachable computer on a chat's first turn", () => {
    const entries = planSidekickLineEntries({ messages: [], nodes: [MAC, PC] });

    expect(entries).toEqual([
      {
        type: "sidekick-mode-changed",
        text: MAC.line,
        rollupKey: "sidekick-mode:n-mac",
        modelContextLimit: 1,
        data: { nodeId: "n-mac", computer: "Frank's MacBook", mode: "observe", line: MAC.line },
        idempotencyKey: expect.stringMatching(/^sidekick-line:n-mac:up:[0-9a-f]{12}$/),
      },
      {
        type: "sidekick-mode-changed",
        text: PC.line,
        rollupKey: "sidekick-mode:n-pc",
        modelContextLimit: 1,
        data: { nodeId: "n-pc", computer: "Frank's PC", mode: "full-access", line: PC.line },
        idempotencyKey: expect.stringMatching(/^sidekick-line:n-pc:up:[0-9a-f]{12}$/),
      },
    ]);
  });

  it("writes nothing on a later turn when the transcript already says what is true", () => {
    // THE point of #810: the chat reads the line once, where it happened, and
    // every later turn adds nothing, so nothing new sits after its newest message.
    const first = written(planSidekickLineEntries({ messages: [], nodes: [MAC, PC] }));
    const history = [...first, USER, ASSISTANT, USER, ASSISTANT];

    expect(planSidekickLineEntries({ messages: history, nodes: [MAC, PC] })).toEqual([]);
  });

  it("writes the new line when a computer's access changed, and only that computer's", () => {
    const history = [...written(planSidekickLineEntries({ messages: [], nodes: [MAC, PC] })), USER, ASSISTANT];
    const macNow = { ...MAC, mode: "full-access" as const, line: "[Sidekick on Frank's MacBook: Full access, zsh]" };

    const entries = planSidekickLineEntries({ messages: history, nodes: [macNow, PC] });

    expect(entries.map((entry) => entry.text)).toEqual([macNow.line]);
    expect(entries[0]?.data).toMatchObject({ nodeId: "n-mac", mode: "full-access", line: macNow.line });
  });

  it("says a computer the chat knew as there has disconnected, by the name it used", () => {
    const history = [...written(planSidekickLineEntries({ messages: [], nodes: [MAC, PC] })), USER, ASSISTANT];

    const entries = planSidekickLineEntries({ messages: history, nodes: [MAC] });

    expect(entries).toEqual([
      {
        type: "sidekick-mode-changed",
        text: "Sidekick on Frank's PC disconnected",
        rollupKey: "sidekick-mode:n-pc",
        modelContextLimit: 1,
        data: { nodeId: "n-pc", computer: "Frank's PC", connection: "down" },
        idempotencyKey: "sidekick-line:n-pc:down",
      },
    ]);
    // And says it once.
    const after = [...history, ...written(entries), USER, ASSISTANT];
    expect(planSidekickLineEntries({ messages: after, nodes: [MAC] })).toEqual([]);
  });

  it("writes the line again when a disconnected computer comes back, even unchanged", () => {
    const history = [
      sidekickEntry("n-pc", { computer: "Frank's PC", mode: "full-access", line: PC.line }),
      USER,
      sidekickEntry("n-pc", { computer: "Frank's PC", connection: "down" }),
      ASSISTANT,
    ];

    expect(planSidekickLineEntries({ messages: history, nodes: [PC] }).map((entry) => entry.text)).toEqual([PC.line]);
  });

  it("neither restates nor calls disconnected a connected computer this chat is not told about", () => {
    // A browser line reaches only a chat with the browser tool. The chat heard
    // of it once; it is still connected, just not this chat's to be told.
    const history = [
      sidekickEntry("n-brave", {
        computer: "Brave on Windows",
        line: "[Sidekick in Brave on Windows: Observe only: page]",
      }),
    ];

    expect(
      planSidekickLineEntries({ messages: history, nodes: [PC], otherConnectedNodeIds: new Set(["n-brave"]) }).map(
        (entry) => entry.text,
      ),
    ).toEqual([PC.line]);
  });

  it("writes nothing for a computer the chat never heard of and that is not connected", () => {
    expect(planSidekickLineEntries({ messages: [USER, ASSISTANT], nodes: [] })).toEqual([]);
  });

  it("finds an announcement that already carried the line, and does not repeat it", () => {
    // A mode change or reconnect announcement lands mid-conversation in the
    // chats that were driving the computer, with the line after the change.
    const history = [
      USER,
      sidekickEntry("n-pc", { computer: "Frank's PC", connection: "up", line: PC.line }),
      ASSISTANT,
    ];

    expect(planSidekickLineEntries({ messages: history, nodes: [PC] })).toEqual([]);
  });

  it("restates the line once after an older announcement that carried no line", () => {
    // Transcripts from before #810 hold `switched to <Mode>` entries without
    // `data.line`: the computer is there, with a line the chat was never told.
    const history = [
      sidekickEntry("n-pc", { computer: "Frank's PC", mode: "observe", previousMode: "off" }),
      USER,
      ASSISTANT,
    ];

    expect(planSidekickLineEntries({ messages: history, nodes: [PC] }).map((entry) => entry.text)).toEqual([PC.line]);
  });

  it("restates the line after compaction took the old entry out of the chat's history", () => {
    // The model context after a compaction is the summary and the recent
    // messages; if the Sidekick entry went with the compacted part, the model no
    // longer has it, and it gets it back.
    const compacted = [{ role: "user", content: "<summary>" }, ASSISTANT, USER];

    expect(planSidekickLineEntries({ messages: compacted, nodes: [PC] }).map((entry) => entry.text)).toEqual([PC.line]);
  });

  it("reads only typed Sidekick entries, never text that merely looks like one", () => {
    const history = [
      { role: "user", content: `I pasted this: ${PC.line}` },
      buildSystemEntryMessage({ type: "system-notice", text: PC.line, data: { nodeId: "n-pc", line: PC.line } }),
      ASSISTANT,
    ];

    expect(planSidekickLineEntries({ messages: history, nodes: [PC] }).map((entry) => entry.text)).toEqual([PC.line]);
  });
});

describe("readLastSidekickStates", () => {
  it("takes the newest entry per computer", () => {
    const states = readLastSidekickStates([
      sidekickEntry("n-pc", { computer: "Frank's PC", connection: "down" }),
      sidekickEntry("n-pc", { computer: "Frank's PC", line: PC.line }),
      sidekickEntry("n-mac", { computer: "Frank's MacBook", connection: "down" }),
    ]);

    expect(states.get("n-pc")).toEqual({ line: PC.line, computer: "Frank's PC", down: false });
    expect(states.get("n-mac")).toEqual({ computer: "Frank's MacBook", down: true });
  });
});

describe("listSidekickLineNodes", () => {
  it("lists the computers that report a mode, with the line the prompt builder would render, in its order", () => {
    setSidekickPromptNodeSource({
      listConnected: () => [
        {
          nodeId: "n-pc",
          displayName: "Frank's PC",
          caps: ["sidekick.mode:full-access", "sidekick.shell:PowerShell 7"],
        },
        { nodeId: "n-box", displayName: "runner-host", caps: [] },
        { nodeId: "n-mac", displayName: "Frank's MacBook", caps: ["sidekick.mode:observe"] },
      ],
    });

    expect(listSidekickLineNodes()).toEqual([MAC, PC]);
  });
});

describe("withoutOperatorDeviceEntries", () => {
  it("replaces every entry that describes the operator's paired devices with a fixed placeholder of the same shape, and touches nothing else", () => {
    const line = sidekickEntry("n-pc", { computer: "Frank's PC", line: PC.line }, PC.line);
    const windowAttached = buildSystemEntryMessage({
      type: "system-notice",
      text: "Surface attached: sidekick-desktop (native chat window on Frank's PC) [Sidekick desktop 0.2.0 on Windows]",
      data: { source: "surface", surface: "sidekick-desktop", event: "attached", instanceId: "w1" },
    });
    const otherSurface = buildSystemEntryMessage({
      type: "system-notice",
      text: "Surface attached: voice",
      data: { source: "surface", surface: "voice", event: "attached", instanceId: "v1" },
    });
    const restart = buildSystemEntryMessage({ type: "gateway-restart", text: "restarted" });

    const masked = withoutOperatorDeviceEntries([USER, line, windowAttached, otherSurface, restart, ASSISTANT]);
    expect(masked).toHaveLength(6);
    expect(masked[0]).toBe(USER);
    expect(masked[3]).toBe(otherSurface);
    expect(masked[4]).toBe(restart);
    expect(masked[5]).toBe(ASSISTANT);

    for (const [slot, original] of [
      [masked[1], line],
      [masked[2], windowAttached],
    ] as const) {
      expect(isOperatorDeviceEntry(slot)).toBe(false);
      expect(slot).toMatchObject({
        role: "user",
        content: `[system] ${OPERATOR_DEVICE_ENTRY_PLACEHOLDER}`,
        timestamp: original.timestamp,
        provenance: { kind: "internal_system" },
        playerOneSystem: { type: "system-notice", severity: "info", forwardToModel: true },
      });
      const serialized = JSON.stringify(slot);
      expect(serialized).not.toContain("Sidekick");
      expect(serialized).not.toContain("sidekick");
      expect(serialized).not.toContain("Frank");
      expect(serialized).not.toContain("n-pc");
    }

    // Running again over already-masked history is a no-op (same array reference).
    expect(withoutOperatorDeviceEntries(masked)).toBe(masked);
  });

  it("returns the same array when there is nothing to replace, so the payload is untouched", () => {
    const messages = [USER, ASSISTANT];
    expect(withoutOperatorDeviceEntries(messages)).toBe(messages);
  });

  it("replaces a surface entry written before the rename, under its old surface name (ruling 45)", () => {
    // Literal on purpose: the surface an older Sidekick reported, as stored.
    const oldBrowser = buildSystemEntryMessage({
      type: "system-notice",
      text: "Surface attached: rider-browser",
      data: { source: "surface", surface: "rider-browser", event: "attached", instanceId: "b1" },
    });
    const masked = withoutOperatorDeviceEntries([USER, oldBrowser, ASSISTANT]);
    expect(masked).toHaveLength(3);
    expect(masked[0]).toBe(USER);
    expect(masked[2]).toBe(ASSISTANT);
    expect(JSON.stringify(masked[1])).not.toContain("rider-browser");
    expect(masked[1]).toMatchObject({
      role: "user",
      content: `[system] ${OPERATOR_DEVICE_ENTRY_PLACEHOLDER}`,
      playerOneSystem: { type: "system-notice", severity: "info", forwardToModel: true },
    });
  });
});
