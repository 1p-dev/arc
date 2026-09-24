// What a chat's transcript says about the operator's Easy Rider computers, and
// what brings it up to date (#810). The rules: a line is written only when it
// changes for that chat (its first turn, a connect, a disconnect, a change of
// access), one rollup key per computer, and nothing when the transcript already
// says what is true.

import { afterEach, describe, expect, it } from "vitest";
import { buildSystemEntryMessage } from "../sessions/system-entry.js";
import { listRiderLineNodes, setRiderPromptNodeSource, type RiderLineNode } from "./rider-node-prompt.js";
import {
  planRiderLineEntries,
  readLastRiderStates,
  riderModeRollupKey,
  withoutOperatorDeviceEntries,
} from "./rider-session-lines.js";

afterEach(() => {
  setRiderPromptNodeSource(null);
});

const PC: RiderLineNode = {
  nodeId: "n-pc",
  computer: "Frank's PC",
  mode: "full-access",
  surface: "computer",
  line: "[Easy Rider on Frank's PC: Full access, PowerShell 7]",
};
const MAC: RiderLineNode = {
  nodeId: "n-mac",
  computer: "Frank's MacBook",
  mode: "observe",
  surface: "computer",
  line: "[Easy Rider on Frank's MacBook: Observe only]",
};

/** A Rider entry as the runner or an announcement writes it. */
function riderEntry(nodeId: string, data: Record<string, unknown>, text = "x") {
  return buildSystemEntryMessage({
    type: "rider-mode-changed",
    text,
    rollupKey: riderModeRollupKey(nodeId),
    modelContextLimit: 1,
    data: { nodeId, ...data },
  });
}

/** What the planner wrote, as the transcript would hold it. */
function written(entries: ReturnType<typeof planRiderLineEntries>) {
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

describe("planRiderLineEntries", () => {
  it("writes one line per reachable computer on a chat's first turn", () => {
    const entries = planRiderLineEntries({ messages: [], nodes: [MAC, PC] });

    expect(entries).toEqual([
      {
        type: "rider-mode-changed",
        text: MAC.line,
        rollupKey: "rider-mode:n-mac",
        modelContextLimit: 1,
        data: { nodeId: "n-mac", computer: "Frank's MacBook", mode: "observe", line: MAC.line },
        idempotencyKey: expect.stringMatching(/^rider-line:n-mac:up:[0-9a-f]{12}$/),
      },
      {
        type: "rider-mode-changed",
        text: PC.line,
        rollupKey: "rider-mode:n-pc",
        modelContextLimit: 1,
        data: { nodeId: "n-pc", computer: "Frank's PC", mode: "full-access", line: PC.line },
        idempotencyKey: expect.stringMatching(/^rider-line:n-pc:up:[0-9a-f]{12}$/),
      },
    ]);
  });

  it("writes nothing on a later turn when the transcript already says what is true", () => {
    // THE point of #810: the chat reads the line once, where it happened, and
    // every later turn adds nothing, so nothing new sits after its newest message.
    const first = written(planRiderLineEntries({ messages: [], nodes: [MAC, PC] }));
    const history = [...first, USER, ASSISTANT, USER, ASSISTANT];

    expect(planRiderLineEntries({ messages: history, nodes: [MAC, PC] })).toEqual([]);
  });

  it("writes the new line when a computer's access changed, and only that computer's", () => {
    const history = [...written(planRiderLineEntries({ messages: [], nodes: [MAC, PC] })), USER, ASSISTANT];
    const macNow = { ...MAC, mode: "full-access" as const, line: "[Easy Rider on Frank's MacBook: Full access, zsh]" };

    const entries = planRiderLineEntries({ messages: history, nodes: [macNow, PC] });

    expect(entries.map((entry) => entry.text)).toEqual([macNow.line]);
    expect(entries[0]?.data).toMatchObject({ nodeId: "n-mac", mode: "full-access", line: macNow.line });
  });

  it("says a computer the chat knew as there has disconnected, by the name it used", () => {
    const history = [...written(planRiderLineEntries({ messages: [], nodes: [MAC, PC] })), USER, ASSISTANT];

    const entries = planRiderLineEntries({ messages: history, nodes: [MAC] });

    expect(entries).toEqual([
      {
        type: "rider-mode-changed",
        text: "Easy Rider on Frank's PC disconnected",
        rollupKey: "rider-mode:n-pc",
        modelContextLimit: 1,
        data: { nodeId: "n-pc", computer: "Frank's PC", connection: "down" },
        idempotencyKey: "rider-line:n-pc:down",
      },
    ]);
    // And says it once.
    const after = [...history, ...written(entries), USER, ASSISTANT];
    expect(planRiderLineEntries({ messages: after, nodes: [MAC] })).toEqual([]);
  });

  it("writes the line again when a disconnected computer comes back, even unchanged", () => {
    const history = [
      riderEntry("n-pc", { computer: "Frank's PC", mode: "full-access", line: PC.line }),
      USER,
      riderEntry("n-pc", { computer: "Frank's PC", connection: "down" }),
      ASSISTANT,
    ];

    expect(planRiderLineEntries({ messages: history, nodes: [PC] }).map((entry) => entry.text)).toEqual([PC.line]);
  });

  it("neither restates nor calls disconnected a connected computer this chat is not told about", () => {
    // A browser line reaches only a chat with the browser tool. The chat heard
    // of it once; it is still connected, just not this chat's to be told.
    const history = [
      riderEntry("n-brave", {
        computer: "Brave on Windows",
        line: "[Easy Rider in Brave on Windows: Observe only: page]",
      }),
    ];

    expect(
      planRiderLineEntries({ messages: history, nodes: [PC], otherConnectedNodeIds: new Set(["n-brave"]) }).map(
        (entry) => entry.text,
      ),
    ).toEqual([PC.line]);
  });

  it("writes nothing for a computer the chat never heard of and that is not connected", () => {
    expect(planRiderLineEntries({ messages: [USER, ASSISTANT], nodes: [] })).toEqual([]);
  });

  it("finds an announcement that already carried the line, and does not repeat it", () => {
    // A mode change or reconnect announcement lands mid-conversation in the
    // chats that were driving the computer, with the line after the change.
    const history = [USER, riderEntry("n-pc", { computer: "Frank's PC", connection: "up", line: PC.line }), ASSISTANT];

    expect(planRiderLineEntries({ messages: history, nodes: [PC] })).toEqual([]);
  });

  it("restates the line once after an older announcement that carried no line", () => {
    // Transcripts from before #810 hold `switched to <Mode>` entries without
    // `data.line`: the computer is there, with a line the chat was never told.
    const history = [
      riderEntry("n-pc", { computer: "Frank's PC", mode: "observe", previousMode: "off" }),
      USER,
      ASSISTANT,
    ];

    expect(planRiderLineEntries({ messages: history, nodes: [PC] }).map((entry) => entry.text)).toEqual([PC.line]);
  });

  it("restates the line after compaction took the old entry out of the chat's history", () => {
    // The model context after a compaction is the summary and the recent
    // messages; if the Rider entry went with the compacted part, the model no
    // longer has it, and it gets it back.
    const compacted = [{ role: "user", content: "<summary>" }, ASSISTANT, USER];

    expect(planRiderLineEntries({ messages: compacted, nodes: [PC] }).map((entry) => entry.text)).toEqual([PC.line]);
  });

  it("reads only typed Rider entries, never text that merely looks like one", () => {
    const history = [
      { role: "user", content: `I pasted this: ${PC.line}` },
      buildSystemEntryMessage({ type: "system-notice", text: PC.line, data: { nodeId: "n-pc", line: PC.line } }),
      ASSISTANT,
    ];

    expect(planRiderLineEntries({ messages: history, nodes: [PC] }).map((entry) => entry.text)).toEqual([PC.line]);
  });
});

describe("readLastRiderStates", () => {
  it("takes the newest entry per computer", () => {
    const states = readLastRiderStates([
      riderEntry("n-pc", { computer: "Frank's PC", connection: "down" }),
      riderEntry("n-pc", { computer: "Frank's PC", line: PC.line }),
      riderEntry("n-mac", { computer: "Frank's MacBook", connection: "down" }),
    ]);

    expect(states.get("n-pc")).toEqual({ line: PC.line, computer: "Frank's PC", down: false });
    expect(states.get("n-mac")).toEqual({ computer: "Frank's MacBook", down: true });
  });
});

describe("listRiderLineNodes", () => {
  it("lists the computers that report a mode, with the line the prompt builder would render, in its order", () => {
    setRiderPromptNodeSource({
      listConnected: () => [
        { nodeId: "n-pc", displayName: "Frank's PC", caps: ["rider.mode:full-access", "rider.shell:PowerShell 7"] },
        { nodeId: "n-box", displayName: "runner-host", caps: [] },
        { nodeId: "n-mac", displayName: "Frank's MacBook", caps: ["rider.mode:observe"] },
      ],
    });

    expect(listRiderLineNodes()).toEqual([MAC, PC]);
  });
});

describe("withoutOperatorDeviceEntries", () => {
  it("takes out every entry that describes the operator's paired devices, and nothing else", () => {
    const line = riderEntry("n-pc", { computer: "Frank's PC", line: PC.line }, PC.line);
    const windowAttached = buildSystemEntryMessage({
      type: "system-notice",
      text: "Surface attached: rider-desktop (native chat window on Frank's PC) [Easy Rider desktop 0.2.0 on Windows]",
      data: { source: "surface", surface: "rider-desktop", event: "attached", instanceId: "w1" },
    });
    const otherSurface = buildSystemEntryMessage({
      type: "system-notice",
      text: "Surface attached: voice",
      data: { source: "surface", surface: "voice", event: "attached", instanceId: "v1" },
    });
    const restart = buildSystemEntryMessage({ type: "gateway-restart", text: "restarted" });

    expect(withoutOperatorDeviceEntries([USER, line, windowAttached, otherSurface, restart, ASSISTANT])).toEqual([
      USER,
      otherSurface,
      restart,
      ASSISTANT,
    ]);
  });

  it("returns the same array when there is nothing to take out, so the payload is untouched", () => {
    const messages = [USER, ASSISTANT];
    expect(withoutOperatorDeviceEntries(messages)).toBe(messages);
  });
});
