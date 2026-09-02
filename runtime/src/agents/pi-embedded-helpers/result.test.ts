import { describe, expect, it } from "vitest";
import { didAgentRunAnswerSuccessfully } from "./result.js";

describe("didAgentRunAnswerSuccessfully", () => {
  it.each([
    [{ payloads: [{ text: "ok" }], meta: { stopReason: "end_turn" } }, true],
    [{ payloads: [], meta: {} }, true],
    [{ payloads: [{ isError: true }], meta: {} }, false],
    [{ payloads: [{ isError: true }, {}], meta: {} }, true],
    [{ payloads: [], meta: { stopReason: "error" } }, false],
    [{ payloads: [], meta: { stopReason: "timeout" } }, false],
    [{ payloads: [], meta: { stopReason: "aborted" } }, false],
    [{ payloads: [], meta: { aborted: true } }, false],
    [
      {
        payloads: [],
        meta: {
          aborted: true,
          abortReason: "sessions_yield",
          stopReason: "end_turn",
        },
      },
      true,
    ],
    [
      {
        payloads: [],
        meta: {
          aborted: true,
          abortReason: "sessions_yield",
          stopReason: "aborted",
        },
      },
      false,
    ],
    [
      {
        payloads: [],
        meta: {
          aborted: true,
          abortReason: "sessions_yield",
          stopReason: "error",
        },
      },
      false,
    ],
    [
      {
        payloads: [],
        meta: {
          aborted: true,
          abortReason: "user_stop",
          stopReason: "end_turn",
        },
      },
      false,
    ],
    [
      {
        payloads: [],
        meta: {
          aborted: true,
          abortReason: "superseded",
          stopReason: "end_turn",
        },
      },
      false,
    ],
    [
      {
        payloads: [],
        meta: {
          aborted: true,
          abortReason: "request_timeout",
          stopReason: "end_turn",
        },
      },
      false,
    ],
    [{ payloads: [], meta: { error: new Error("failed") } }, false],
  ] as const)("classifies %#", (result, expected) => {
    expect(didAgentRunAnswerSuccessfully(result)).toBe(expected);
  });
});
