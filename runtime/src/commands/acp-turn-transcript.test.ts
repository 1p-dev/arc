import { describe, expect, it } from "vitest";
import { HARNESS_STEP_OUTPUT_MAX_CHARS, harnessUpdateEvent } from "../acp/harness-client/events.js";
import type { AcpRuntimeEvent } from "../acp/runtime/types.js";
import { type AcpTurnAgentEvent, createAcpTurnTranscript, harnessToolName } from "./acp-turn-transcript.js";

function harnessTurn() {
  const written: Array<Record<string, unknown>> = [];
  const live: AcpTurnAgentEvent[] = [];
  const turn = createAcpTurnTranscript({
    append: (message) => written.push(message),
    emit: (event) => live.push(event),
    now: () => 1_000,
  });
  const feed = (...events: AcpRuntimeEvent[]) => {
    for (const event of events) {
      turn.onEvent(event);
    }
  };
  return { turn, written, live, feed };
}

const text = (value: string): AcpRuntimeEvent => ({ type: "text_delta", text: value, stream: "output" });
const thought = (value: string): AcpRuntimeEvent => ({ type: "text_delta", text: value, stream: "thought" });
const tool = (toolCallId: string | undefined, status: string, title = "Read src/app.ts"): AcpRuntimeEvent => ({
  type: "tool_call",
  text: `${title} (${status})`,
  title,
  status,
  kind: "read",
  ...(toolCallId ? { toolCallId } : {}),
});

describe("an ACP harness turn in its transcript", () => {
  it("writes the user message when the turn starts, before the harness says anything", () => {
    const { turn, written } = harnessTurn();
    turn.begin({ role: "user", content: "fix the build", timestamp: 1 });
    expect(written).toEqual([{ role: "user", content: "fix the build", timestamp: 1 }]);
  });

  it("writes each step as the harness reports it: thinking and text, then the call beside its result", () => {
    const { turn, written, feed } = harnessTurn();
    feed(thought("The build fails in app.ts."), text("I'll read it."), tool("t1", "pending"));
    // The call ends the message so far, which is written at once.
    expect(written).toEqual([
      expect.objectContaining({
        role: "assistant",
        stopReason: "stop",
        content: [
          { type: "thinking", thinking: "The build fails in app.ts." },
          { type: "text", text: "I'll read it." },
        ],
      }),
    ]);
    feed(tool("t1", "in_progress"));
    expect(written).toHaveLength(1);
    feed(tool("t1", "completed"));
    expect(written.slice(1)).toEqual([
      expect.objectContaining({
        role: "assistant",
        stopReason: "toolUse",
        content: [
          { type: "toolCall", id: "t1", name: "harness_read", arguments: { title: "Read src/app.ts", kind: "read" } },
        ],
      }),
      expect.objectContaining({ role: "toolResult", toolCallId: "t1", toolName: "harness_read", isError: false }),
    ]);
    feed(text("Fixed."), { type: "done", stopReason: "end_turn" });
    turn.finish();
    expect(written[3]).toMatchObject({
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Fixed." }],
    });
    expect(turn.finalText()).toBe("I'll read it.\n\nFixed.");
  });

  it("writes calls the harness runs at once each beside its own result, in the order they finish", () => {
    const { written, feed } = harnessTurn();
    feed(tool("a", "pending", "Read a.ts"), tool("b", "pending", "Read b.ts"), tool("b", "completed", "Read b.ts"));
    feed(tool("a", "completed", "Read a.ts"));
    const ids = written.map((message) =>
      message.role === "toolResult"
        ? `result ${String(message.toolCallId)}`
        : `call ${String((message.content as Array<{ id?: string }>)[0]?.id)}`,
    );
    expect(ids).toEqual(["call b", "result b", "call a", "result a"]);
  });

  it("streams thinking on the thinking stream and tool steps on the tool stream, as an embedded run does", () => {
    const { live, feed } = harnessTurn();
    feed(thought("Look at "), thought("the logs."), tool("t1", "pending"), tool("t1", "failed"));
    // The word being written is held until the text goes on past it or the message ends (`harness-text-stream.ts`).
    expect(live).toEqual([
      { stream: "thinking", data: { text: "Look at ", delta: "Look at " } },
      { stream: "thinking", data: { text: "Look at the ", delta: "the " } },
      { stream: "thinking", data: { text: "Look at the logs.", delta: "logs." } },
      {
        stream: "tool",
        data: { phase: "start", name: "harness_read", toolCallId: "t1", args: { title: "Read src/app.ts" } },
      },
      { stream: "tool", data: { phase: "result", name: "harness_read", toolCallId: "t1", isError: true } },
    ]);
  });

  it("takes a resent whole thought as the thought so far, not a second copy", () => {
    const { turn, written, feed } = harnessTurn();
    feed(thought("Plan: "), thought("Plan: read, then fix."));
    turn.finish();
    expect(written[0]).toMatchObject({ content: [{ type: "thinking", thinking: "Plan: read, then fix." }] });
  });

  it("restarts the live text after a call while the delta keeps the whole turn's separator for the parent relay", () => {
    const { turn, live, feed } = harnessTurn();
    feed(text("Running it."), tool("t1", "completed"), text("Done."));
    turn.finish();
    const assistant = live.filter((event) => event.stream === "assistant").map((event) => event.data);
    // The word being written is held until the text goes past it or the message ends (`harness-text-stream.ts`).
    expect(assistant).toEqual([
      { text: "Running ", delta: "Running " },
      { text: "Running it.", delta: "it." },
      { text: "Done.", delta: "\n\nDone." },
    ]);
  });

  it("starts a new message when the harness thinks again after its text, so the order reads as it happened", () => {
    const { turn, written, feed } = harnessTurn();
    feed(text("First."), thought("Now the second part."), text("Second."));
    turn.finish();
    expect(written.map((message) => message.content)).toEqual([
      [{ type: "text", text: "First." }],
      [
        { type: "thinking", thinking: "Now the second part." },
        { type: "text", text: "Second." },
      ],
    ]);
  });

  it("closes a call the harness never finished, saying the turn was stopped when it was", () => {
    const stopped = harnessTurn();
    stopped.feed(tool("t1", "in_progress", "Run tests"));
    stopped.turn.finish({ interrupted: true });
    expect(stopped.written.at(-1)).toMatchObject({
      role: "toolResult",
      toolCallId: "t1",
      isError: false,
      content: [{ type: "text", text: "Run tests (stopped with the turn)" }],
    });

    const ended = harnessTurn();
    ended.feed(tool("t1", "in_progress", "Run tests"));
    ended.turn.finish();
    expect(ended.written.at(-1)).toMatchObject({ content: [{ type: "text", text: "Run tests (no result reported)" }] });
  });

  it("gives a call with no id its own, and writes its result at once when it arrives finished", () => {
    const { written, feed } = harnessTurn();
    feed(tool(undefined, "completed", "Search the repo"), tool(undefined, "completed", "Search again"));
    expect(written.map((message) => message.role)).toEqual(["assistant", "toolResult", "assistant", "toolResult"]);
    expect(written[1]).toMatchObject({ toolCallId: "acp-tool-1" });
    expect(written[3]).toMatchObject({ toolCallId: "acp-tool-2" });
  });

  it("writes nothing for status, plan and usage updates, which only end the text segment", () => {
    const { turn, written, feed } = harnessTurn();
    feed(text("One"), { type: "status", text: "usage updated: 1/2", tag: "usage_update" }, text("Two"));
    turn.finish();
    expect(written).toEqual([expect.objectContaining({ content: [{ type: "text", text: "One\n\nTwo" }] })]);
    expect(turn.finalText()).toBe("One\n\nTwo");
  });

  it("writes a think call as a thinking entry with its title, not as a tool call", () => {
    const { turn, written, live, feed } = harnessTurn();
    const think = (status: string, id = "g1"): AcpRuntimeEvent => ({
      type: "tool_call",
      text: `Guardian Review (${status})`,
      title: "Guardian Review",
      status,
      kind: "think",
      toolCallId: id,
    });
    feed(think("pending"), think("in_progress"), think("completed"), text("Looks fine."));
    turn.finish();
    expect(written).toEqual([
      expect.objectContaining({
        role: "assistant",
        stopReason: "stop",
        content: [
          { type: "thinking", thinking: "Guardian Review" },
          { type: "text", text: "Looks fine." },
        ],
      }),
    ]);
    expect(live.filter((event) => event.stream === "tool")).toEqual([]);
    const thinking = live.filter((event) => event.stream === "thinking").map((event) => event.data.delta);
    expect(thinking.join("")).toBe("Guardian Review");
  });

  // Frank, 21 Nov: a harness step read "tool call (completed)", nothing more. Its input and what it reported are its own.
  it("writes what a step was called with in its arguments, and what it reported as its result", () => {
    const { written, feed } = harnessTurn();
    feed(
      {
        type: "tool_call",
        text: "Run tests",
        title: "Run tests",
        status: "pending",
        kind: "execute",
        toolCallId: "b1",
        input: '{"command":"pnpm test"}',
      },
      {
        type: "tool_call",
        text: "Run tests (completed)",
        title: "Run tests",
        status: "completed",
        kind: "execute",
        toolCallId: "b1",
        output: "12 passed",
      },
    );
    expect(written).toEqual([
      expect.objectContaining({
        content: [
          {
            type: "toolCall",
            id: "b1",
            name: "harness_execute",
            arguments: { title: "Run tests", kind: "execute", input: '{"command":"pnpm test"}' },
          },
        ],
      }),
      expect.objectContaining({ role: "toolResult", toolCallId: "b1", content: [{ type: "text", text: "12 passed" }] }),
    ]);
  });

  // 25 Nov 2026: a long step's input was cut as a text at 4,000 characters, which left invalid JSON in its row.
  it("writes a long step's input as JSON still, cut inside its values and marked", () => {
    const { written, feed } = harnessTurn();
    const command = `bash -c '${"a".repeat(9_000)}'`;
    feed({
      type: "tool_call",
      text: "Terminal",
      title: "Terminal",
      status: "completed",
      kind: "execute",
      toolCallId: "long1",
      input: JSON.stringify({ command, description: "a long one" }),
    });
    const content = (written[0]?.content ?? []) as Array<{ arguments: { input: string } }>;
    const input = content[0]?.arguments.input ?? "";
    expect(input.length).toBeLessThanOrEqual(4_000);
    const parsed = JSON.parse(input) as { command: string; description: string };
    expect(parsed.description).toBe("a long one");
    expect(parsed.command.endsWith("\n…(truncated)")).toBe(true);
  });

  // Frank, 21 Nov: a harness's own subagents show as Arc's own helpers do, with their brief and their result. Claude
  // Code sends its Agent tool with the ACP kind `think`, which would otherwise fold it into the thinking.
  it("writes one of the harness's own subagents as a step with its brief and its report, not as thinking", () => {
    const { written, live, feed } = harnessTurn();
    const agent = (status: string, extra: Partial<AcpRuntimeEvent> = {}): AcpRuntimeEvent =>
      ({
        type: "tool_call",
        text: `Review the parser (${status})`,
        title: "Review the parser",
        status,
        kind: "think",
        toolCallId: "a1",
        ...extra,
      }) as AcpRuntimeEvent;
    feed(
      agent("pending", { subagent: true, input: "Read src/parser.ts and list the bugs." }),
      // Its later updates need not say again that it is a subagent.
      agent("completed", { output: "Two bugs: an off-by-one and a missing escape." }),
    );
    expect(written).toEqual([
      expect.objectContaining({
        content: [
          {
            type: "toolCall",
            id: "a1",
            name: "harness_subagent",
            arguments: { title: "Review the parser", brief: "Read src/parser.ts and list the bugs." },
          },
        ],
      }),
      expect.objectContaining({
        role: "toolResult",
        toolName: "harness_subagent",
        content: [{ type: "text", text: "Two bugs: an off-by-one and a missing escape." }],
      }),
    ]);
    expect(live.filter((event) => event.stream === "thinking")).toEqual([]);
  });

  it("joins a think call to the thinking before it, and a second think call after it", () => {
    const { turn, written, feed } = harnessTurn();
    feed(thought("Checking the diff."));
    feed({ type: "tool_call", text: "Second look", title: "Second look", status: "completed", kind: "think" });
    turn.finish();
    expect(written).toEqual([
      expect.objectContaining({ content: [{ type: "thinking", thinking: "Checking the diff.\n\nSecond look" }] }),
    ]);
  });

  it("says whether the turn left anything to read, so a blank turn is not passed off as a reply", () => {
    const blank = harnessTurn();
    blank.feed(
      { type: "status", text: "usage updated: 1/2", tag: "usage_update" },
      { type: "done", stopReason: "end_turn" },
    );
    blank.turn.finish();
    expect(blank.turn.hasOutput()).toBe(false);

    const thinkingOnly = harnessTurn();
    thinkingOnly.feed(thought("Hmm."));
    thinkingOnly.turn.finish();
    expect(thinkingOnly.turn.hasOutput()).toBe(true);

    const stepOnly = harnessTurn();
    stepOnly.feed(tool("t1", "completed"));
    stepOnly.turn.finish();
    expect(stepOnly.turn.hasOutput()).toBe(true);

    const textOnly = harnessTurn();
    textOnly.feed(text("Done."));
    expect(textOnly.turn.hasOutput()).toBe(true);

    // A deliberate silence (the whole reply is NO_REPLY) is not a blank turn.
    const silent = harnessTurn();
    silent.feed(text("NO_"), text("REPLY"));
    expect(silent.turn.hasOutput()).toBe(true);

    // A reply cut off inside the token is.
    const cutOff = harnessTurn();
    cutOff.feed(text("NO_RE"));
    expect(cutOff.turn.hasOutput()).toBe(false);
  });

  it("writes no stored secret or eh_ credential of its own in a step's title, input or output, or sends one live", () => {
    // A Vault value a harness read from its key file has no shape: only its exact value finds it (review H1).
    const STORED = "plainStoredSecretNoShape0123456789"; // secret-scan-ok: a fixture, stored nowhere
    const EH = `eh_${"A".repeat(43)}`; // secret-scan-ok: a fixture, minted nowhere
    const written: Array<Record<string, unknown>> = [];
    const live: AcpTurnAgentEvent[] = [];
    const turn = createAcpTurnTranscript({
      append: (message) => written.push(message),
      emit: (event) => live.push(event),
      now: () => 1,
      storedSecrets: () => [STORED, EH],
    });
    turn.onEvent(
      harnessUpdateEvent({
        sessionUpdate: "tool_call",
        toolCallId: "t1",
        kind: "execute",
        status: "pending",
        title: `curl -H 'X-Auth: ${STORED}' -H 'Authorization: Bearer abcdefghijklmnopqrstu'`,
        rawInput: { command: `cat "$P1_KEY_FILE_DB" && echo ${STORED}` },
      })!,
    );
    turn.onEvent(
      harnessUpdateEvent({
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: `${EH}\n${STORED}` } }],
      })!,
    );
    turn.finish({ interrupted: false });

    const everything = JSON.stringify({ written, live });
    expect(everything).not.toContain(STORED);
    // A value that is stored nowhere stays as it was written, whatever it looks like.
    expect(everything).toContain("Bearer abcdefghijklmnopqrstu");
    expect(everything).not.toContain(EH.slice(0, 16));
    // The step is still there to read, with what was masked marked as such.
    expect(JSON.stringify(written)).toContain("[masked]");
    expect(live.some((event) => event.stream === "tool" && event.data.phase === "start")).toBe(true);
  });

  it("masks a stored value a cap cut short at the end of a step's text, so no start of it is left", () => {
    const STORED = "anotherStoredValueOfFortyCharacters0123"; // secret-scan-ok: a fixture, stored nowhere
    const written: Array<Record<string, unknown>> = [];
    const turn = createAcpTurnTranscript({
      append: (message) => written.push(message),
      emit: () => {},
      now: () => 1,
      storedSecrets: () => [STORED],
    });
    turn.onEvent({
      type: "tool_call",
      text: "Read (completed)",
      title: "Read",
      kind: "read",
      status: "completed",
      toolCallId: "t2",
      output: `${"x".repeat(50)}${STORED.slice(0, 20)}\n…(truncated)`,
    });
    const result = JSON.stringify(written.find((row) => row.role === "toolResult"));
    expect(result).not.toContain(STORED.slice(0, 12));
    expect(result).toContain("[masked]");
  });

  // Security re-read of lane J, G1 and G4: a harness's model has seen what its key files held and can repeat it in prose.
  describe("masks the harness's own words", () => {
    const STORED = "plainStoredSecretNoShape0123456789"; // secret-scan-ok: a fixture, stored nowhere
    function maskedTurn(values: string[]) {
      const written: Array<Record<string, unknown>> = [];
      const live: AcpTurnAgentEvent[] = [];
      const turn = createAcpTurnTranscript({
        append: (message) => written.push(message),
        emit: (event) => live.push(event),
        now: () => 1,
        storedSecrets: () => values,
      });
      return { turn, written, live };
    }

    it("masks a stored value the harness repeats in its reply, split across two chunks, in rows, live and its reply", () => {
      const { turn, written, live } = maskedTurn([STORED]);
      turn.onEvent({ type: "text_delta", text: `The token is ${STORED.slice(0, 15)}`, stream: "output" });
      turn.onEvent({ type: "text_delta", text: `${STORED.slice(15)} and it works.`, stream: "output" });
      turn.finish({ interrupted: false });

      expect(JSON.stringify({ written, live })).not.toContain(STORED.slice(0, 12));
      expect(turn.finalText()).toBe("The token is [masked] and it works.");
      // What a reader that appends deltas (the start relay) reads is the masked whole.
      const deltas = live.filter((event) => event.stream === "assistant").map((event) => event.data.delta);
      expect(deltas.join("")).toBe("The token is [masked] and it works.");
      expect(written[0]).toMatchObject({ content: [{ type: "text", text: "The token is [masked] and it works." }] });
    });

    it("keeps a link with a token whole in its reply and its step, beside a stored value that stays hidden", () => {
      const link = `https://app.example.test/callback?token=${"z9Y8x7".repeat(6)}&state=${"aB3dE5gH7".repeat(5)}`;
      const { turn, written, live } = maskedTurn([STORED]);
      turn.onEvent(
        harnessUpdateEvent({
          sessionUpdate: "tool_call_update",
          toolCallId: "t1",
          kind: "fetch",
          title: link,
          status: "completed",
          rawInput: { url: link, key: STORED },
          content: [{ type: "content", content: { type: "text", text: `Open ${link} with ${STORED}` } }],
        })!,
      );
      turn.onEvent({ type: "text_delta", text: `Sign in: ${link.slice(0, 60)}`, stream: "output" });
      turn.onEvent({ type: "text_delta", text: `${link.slice(60)} with ${STORED}.`, stream: "output" });
      turn.finish({ interrupted: false });

      const reply = `Sign in: ${link} with [masked].`;
      expect(turn.finalText()).toBe(reply);
      const deltas = live.filter((event) => event.stream === "assistant").map((event) => event.data.delta);
      expect(deltas.join("")).toBe(reply);
      const call = JSON.stringify(written.find((row) => JSON.stringify(row).includes('"harness_fetch"')));
      expect(call).toContain(`"title":"${link}"`);
      // The link stands in the input as well as in the title.
      expect(call.split(link).length).toBeGreaterThanOrEqual(3);
      const result = JSON.stringify(written.find((row) => row.role === "toolResult"));
      expect(result).toContain(`Open ${link} with [masked]`);
      expect(JSON.stringify({ written, live })).not.toContain(STORED);
    });

    it("masks a stored value split across its thinking", () => {
      const { turn, written, live } = maskedTurn([STORED]);
      turn.onEvent({ type: "text_delta", text: `Reading ${STORED.slice(0, 20)}`, stream: "thought" });
      turn.onEvent({ type: "text_delta", text: `${STORED.slice(20)} from the file.`, stream: "thought" });
      turn.finish({ interrupted: false });
      expect(JSON.stringify({ written, live })).not.toContain(STORED.slice(0, 12));
      expect(written[0]).toMatchObject({
        content: [{ type: "thinking", thinking: "Reading [masked] from the file." }],
      });
    });

    it("masks a stored value that also has a shape whole, never shape-masked first into a form it no longer matches", () => {
      const KEY = "sk-ant-api03-Zq7Wx9Pk2Lm4Nb6Vc8Xa1Sd3Fg5Hj"; // secret-scan-ok: a fixture, stored nowhere
      const { turn, written } = maskedTurn([KEY]);
      turn.onEvent(
        harnessUpdateEvent({
          sessionUpdate: "tool_call_update",
          toolCallId: "t1",
          kind: "execute",
          title: `export ANTHROPIC_API_KEY=${KEY}`,
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: `key: ${KEY}` } }],
        })!,
      );
      turn.finish({ interrupted: false });
      const rows = JSON.stringify(written);
      expect(rows).not.toContain(KEY.slice(0, 10));
      expect(rows).not.toContain(KEY.slice(-4));
    });

    it("leaves no prefix of a stored value that straddles the cap", () => {
      const SHORT = "Zq7Wx9Pk2Lm4"; // secret-scan-ok: a fixture, twelve characters, stored nowhere
      const filler = "ab ".repeat(HARNESS_STEP_OUTPUT_MAX_CHARS).slice(0, HARNESS_STEP_OUTPUT_MAX_CHARS - 7);
      const { turn, written } = maskedTurn([SHORT]);
      turn.onEvent(
        harnessUpdateEvent({
          sessionUpdate: "tool_call_update",
          toolCallId: "t1",
          kind: "read",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: `${filler}${SHORT} and more after it` } }],
        })!,
      );
      turn.finish({ interrupted: false });
      const result = written.find((row) => row.role === "toolResult") as { content: Array<{ text: string }> };
      expect(result.content[0]?.text).not.toContain(SHORT.slice(0, 4));
      expect(result.content[0]?.text.endsWith("\n…(truncated)")).toBe(true);
    });

    it("masks a hostile step output in bounded time, and a stored PEM block that starts before the cap whole", () => {
      // Whatever the harness read: BEGINs that never end once took one pass each (security review L1).
      const pem = ["-----BEGIN PRIVATE KEY-----", "Q".repeat(3_000), "-----END PRIVATE KEY-----"].join("\n"); // secret-scan-ok: a fixture
      const started = performance.now();
      const { turn, written } = maskedTurn([pem]);
      turn.onEvent(
        harnessUpdateEvent({
          sessionUpdate: "tool_call_update",
          toolCallId: "h1",
          kind: "read",
          status: "completed",
          rawOutput: "-----BEGIN A-----".repeat(200_000),
        })!,
      );
      turn.onEvent(
        harnessUpdateEvent({
          sessionUpdate: "tool_call_update",
          toolCallId: "h2",
          kind: "read",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: `${"x ".repeat(3_500)}${pem}` } }],
        })!,
      );
      turn.finish({ interrupted: false });
      expect(performance.now() - started).toBeLessThan(2_000);
      const results = written.filter((row) => row.role === "toolResult") as Array<{ content: Array<{ text: string }> }>;
      expect(results[0]?.content[0]?.text.length).toBeLessThanOrEqual(HARNESS_STEP_OUTPUT_MAX_CHARS + 20);
      expect(results[1]?.content[0]?.text).not.toContain("Q".repeat(16));
    });
  });

  it("writes a harness's limit as Arc's own typed entry, once, and one with the failure under the failure's key", () => {
    const written: Array<Record<string, unknown>> = [];
    const turn = createAcpTurnTranscript({
      append: (message) => written.push(message),
      emit: () => {},
      now: () => 1,
      noticeKey: (notice) => (notice.failure ? "run-1:system-error" : `run-1:notice:${notice.kind}`),
    });
    const near = { kind: "usage-limit" as const, reached: false, utilization: 0.9 };
    turn.onEvent({ type: "text_delta", text: "Working on it.", stream: "output" });
    turn.onEvent({ type: "status", text: "Claude Code is close to its usage limit (90% used).", notice: near });
    turn.onEvent({ type: "status", text: "Claude Code is close to its usage limit (90% used).", notice: near });
    turn.onEvent({
      type: "status",
      text: "Claude Code reached its usage limit.",
      notice: { kind: "usage-limit", reached: true, failure: true },
    });
    turn.finish({ interrupted: true });

    // What the harness said before it comes first, then each entry, once.
    expect(written.map((row) => (row.playerOneSystem as { type?: string } | undefined)?.type ?? row.role)).toEqual([
      "assistant",
      "usage-limit",
      "usage-limit",
    ]);
    expect(written[1]).toMatchObject({
      idempotencyKey: "run-1:notice:usage-limit",
      playerOneSystem: { type: "usage-limit", severity: "warn", data: { source: "acp", reached: false } },
    });
    expect(written[2]).toMatchObject({
      idempotencyKey: "run-1:system-error",
      playerOneSystem: { severity: "error", data: { failure: true } },
    });

    // A turn that keys no notices writes none.
    const plain = harnessTurn();
    plain.turn.onEvent({ type: "status", text: "limit", notice: near });
    expect(plain.written).toEqual([]);
  });

  describe("the turn's usage", () => {
    const spent = { calls: 4, input: 6_000, output: 900, cacheRead: 40_000, cacheWrite: 200, costUsd: 0.125 };
    const assistantRows = (written: Array<Record<string, unknown>>) =>
      written.filter((row) => row.role === "assistant");

    it("rides on the last reply row, in a field of its own, and every other row carries none", () => {
      const { turn, written, feed } = harnessTurn();
      feed(text("Reading."), tool("t1", "completed"), text("Fixed."));
      turn.finish({ usage: spent });
      const rows = assistantRows(written);
      expect(rows).toHaveLength(3);
      expect(rows[2]).toMatchObject({
        content: [{ type: "text", text: "Fixed." }],
        harnessTurnUsage: spent,
      });
      for (const earlier of rows.slice(0, 2)) {
        expect(earlier).not.toHaveProperty("harnessTurnUsage");
      }
    });

    // `usage` is one model call's as the runtime reads it: the gateway bills a session turn from it, and a status line
    // gives its prompt as the context. The calls are metered at the endpoint already, and a sum is no prompt's size.
    it("leaves every row's own usage as none, so nothing that reads a row's usage counts the turn", () => {
      const { turn, written, feed } = harnessTurn();
      feed(text("Reading."), tool("t1", "completed"), text("Fixed."));
      turn.finish({ usage: spent });
      for (const row of assistantRows(written)) {
        // No calls of their own either, so the chat adds the turn's rows up to the four calls and not to three more.
        expect(row.usage).toEqual({
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          calls: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        });
      }
    });

    it("rides on the last step a turn that ended on one wrote, since no text came after it", () => {
      const { turn, written, feed } = harnessTurn();
      feed(text("Running."), tool("t1", "pending", "Run tests"), tool("t2", "pending", "Run lint"));
      turn.finish({ interrupted: true, usage: spent });
      const rows = assistantRows(written);
      expect(rows).toHaveLength(3);
      expect(rows[0]).not.toHaveProperty("harnessTurnUsage");
      expect(rows[1]).not.toHaveProperty("harnessTurnUsage");
      expect(rows[2]).toMatchObject({ stopReason: "toolUse", harnessTurnUsage: spent });
    });

    it("is none for a turn with no endpoint calls", () => {
      const { turn, written, feed } = harnessTurn();
      feed(text("Reading."), tool("t1", "completed"), text("Fixed."));
      turn.finish();
      for (const row of assistantRows(written)) {
        expect(row).not.toHaveProperty("harnessTurnUsage");
      }
    });

    it("is written on no row when the turn's last row went out before its end", () => {
      const { turn, written, feed } = harnessTurn();
      feed(text("Reading."), tool("t1", "completed"));
      turn.finish({ usage: spent });
      for (const row of assistantRows(written)) {
        expect(row).not.toHaveProperty("harnessTurnUsage");
      }
    });
  });

  it("names a harness tool as a transcript identifier, from its kind", () => {
    expect(harnessToolName("read")).toBe("harness_read");
    expect(harnessToolName(" Execute ")).toBe("harness_execute");
    expect(harnessToolName("switch mode!")).toBe("harness_switch_mode");
    expect(harnessToolName(undefined)).toBe("harness_tool");
    expect(harnessToolName("../../etc")).toBe("harness_etc");
    expect(harnessToolName("x".repeat(100))).toMatch(/^harness_x{40}$/);
  });
});
