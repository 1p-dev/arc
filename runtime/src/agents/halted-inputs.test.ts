import { describe, expect, it } from "vitest";
import {
  type HaltedInput,
  haltedInputOf,
  haltedInputsOf,
  keptHaltedInputs,
  MAX_HALTED_INPUT_CHARS,
  MAX_HALTED_INPUTS,
} from "./halted-inputs.js";
import type { StoredSessionInputPayload } from "./session-input/types.js";

const MANAGER = "agent:main:subagent:manager";
const payload = (input: StoredSessionInputPayload["input"]): StoredSessionInputPayload => ({ version: 1, input });
const row = (input: StoredSessionInputPayload["input"], idempotencyKey = "k") => ({
  idempotencyKey,
  createdAt: 7,
  payload: payload(input),
});

describe("which queued messages a position's next holder is owed", () => {
  it("a person's own words, with no provenance, are the operator's and move whole", () => {
    expect(haltedInputOf(row({ kind: "user", text: "Turn one section into a checklist." }))).toEqual({
      idempotencyKey: "k",
      queuedAt: 7,
      from: "operator",
      preview: "Turn one section into a checklist.",
      input: { text: "Turn one section into a checklist." },
    });
  });

  it("a teammate's message names its sender and keeps its provenance and its team chat", () => {
    const provenance = { kind: "inter_session" as const, sourceSessionKey: MANAGER, sourceTool: "teammate" };
    const teamChat = { record: { threadId: "t-1" } } as never;
    expect(
      haltedInputOf(row({ kind: "user", text: "Use plain prose.", inputProvenance: provenance, teamChat })),
    ).toMatchObject({
      from: MANAGER,
      input: { text: "Use plain prose.", inputProvenance: provenance, teamChat },
    });
  });

  it("a timer's callback or a command's exit is not a message anyone wrote", () => {
    expect(haltedInputOf(row({ kind: "system", type: "tool-call-recovery", text: "Check." }))).toBeUndefined();
  });

  it.each([
    [
      "an attachment",
      {
        kind: "user" as const,
        text: "Listen.",
        attachments: [{ workspaceId: "w", path: "a.m4a", fileName: "a.m4a", mimeType: "audio/mp4", size: 1 }],
      },
    ],
    [
      "a channel contact's message",
      {
        kind: "user" as const,
        text: "Hello",
        inputProvenance: { kind: "external_user" as const, sourceChannel: "telegram" },
      },
    ],
    [
      "a connected instance's message",
      { kind: "user" as const, text: "Hello", inputProvenance: { kind: "remote_peer" as const } },
    ],
    ["a text past the limit", { kind: "user" as const, text: "x".repeat(MAX_HALTED_INPUT_CHARS + 1) }],
  ])("%s is named by its sender and first words but does not move", (_case, input) => {
    const kept = haltedInputOf(row(input));
    expect(kept).toMatchObject({ idempotencyKey: "k" });
    expect(kept).not.toHaveProperty("input");
    expect(kept?.preview.length).toBeLessThanOrEqual(200);
  });

  it("one of the runtime's own continuations is not a message anyone wrote", () => {
    expect(
      haltedInputOf(row({ kind: "user", text: "Tools loaded.", inputProvenance: { kind: "internal_system" } })),
    ).toBeUndefined();
  });

  it("only a teammate's own message moves: a job's task or a worker's announcement belongs to the session it was for", () => {
    const from = (sourceTool: string) =>
      haltedInputOf(
        row({
          kind: "user",
          text: "Do the task.",
          inputProvenance: { kind: "inter_session", sourceSessionKey: MANAGER, sourceTool },
        }),
      );

    expect(from("teammate")?.input).toBeDefined();
    expect(from("task_spawn_worker")).toMatchObject({ from: MANAGER });
    expect(from("task_spawn_worker")).not.toHaveProperty("input");
  });

  it("names a channel contact by its channel", () => {
    expect(
      haltedInputOf(
        row({ kind: "user", text: "Hello", inputProvenance: { kind: "external_user", sourceChannel: "telegram" } }),
      )?.from,
    ).toBe("external_user (telegram)");
  });

  it("a row that cannot be read is not one", () => {
    expect(haltedInputsOf([{ idempotencyKey: "k", createdAt: 1, payloadJson: "{not json" }])).toEqual([]);
  });
});

describe("keptHaltedInputs: a halted row stays small and loses nothing without a trace", () => {
  const word = (key: string, chars = 10): HaltedInput => ({
    idempotencyKey: key,
    queuedAt: 1,
    from: "operator",
    preview: key,
    input: { text: "x".repeat(chars) },
  });

  it("keeps what it held and what a halt adds, oldest first", () => {
    expect(keptHaltedInputs([word("a")], [word("b")]).map((item) => item.idempotencyKey)).toEqual(["a", "b"]);
  });

  it("past the limit a message is named by its sender and first words only", () => {
    const many = Array.from({ length: MAX_HALTED_INPUTS + 2 }, (_, index) => word(`m${index}`));
    const kept = keptHaltedInputs([], many);

    expect(kept).toHaveLength(MAX_HALTED_INPUTS + 2);
    expect(kept.filter((item) => item.input)).toHaveLength(MAX_HALTED_INPUTS);
    expect(kept.at(-1)).toEqual({
      idempotencyKey: `m${MAX_HALTED_INPUTS + 1}`,
      queuedAt: 1,
      from: "operator",
      preview: `m${MAX_HALTED_INPUTS + 1}`,
    });
  });

  it("past the text budget the rest are named only", () => {
    const kept = keptHaltedInputs(
      [],
      [
        word("a", 8_000),
        word("b", 8_000),
        word("c", 8_000),
        word("d", 8_000),
        word("e", 8_000),
        word("f", 8_000),
        word("g", 8_000),
        word("h", 8_000),
        word("i", 8_000),
      ],
    );

    expect(kept.filter((item) => item.input).map((item) => item.idempotencyKey)).toEqual([
      "a",
      "b",
      "c",
      "d",
      "e",
      "f",
      "g",
      "h",
    ]);
    expect(kept.at(-1)).not.toHaveProperty("input");
  });
});
