/**
 * The protocol's vocabulary against the SDK's own enum.
 *
 * THE CASE THAT BITES is `every state the SDK can name maps to something`: the
 * table here is keyed on protobuf names, so a member the SDK adds or renames
 * would silently become `unknown` -- which is safe, and also means a real state
 * quietly stops being reported. Walking `TaskState` through the SDK's own
 * `taskStateToJSON` is the only way to notice.
 */

import { describe, expect, it } from "vitest";
import { A2A_PUBLIC_TASK_STATES, isTerminalA2aTaskState } from "../conversation/task-state.js";
import { loadA2aSdk } from "./sdk-load.js";
import {
  A2A_SDK_TASK_STATE_NAMES,
  a2aSdkFileParts,
  a2aSdkPartsText,
  a2aSdkTaskStateName,
  mapA2aSdkTaskStateName,
} from "./sdk-mapping.js";

describe("the SDK task-state vocabulary", () => {
  it("names every member of the SDK's enum, or deliberately leaves it unknown", async () => {
    const sdk = await loadA2aSdk();
    const unmapped: string[] = [];
    for (const value of Object.values(sdk.TaskState)) {
      if (typeof value !== "number") {
        continue;
      }
      const name = sdk.taskStateToJSON(value);
      if (!(name in A2A_SDK_TASK_STATE_NAMES)) {
        unmapped.push(name);
      }
    }
    // The two the protocol has for "nothing was said" are the only ones this
    // build refuses to translate, because translating them would invent a fact.
    expect(unmapped.toSorted()).toEqual(["TASK_STATE_UNSPECIFIED", "UNRECOGNIZED"]);
  });

  it("maps every name it knows onto a state this runtime has", () => {
    for (const state of Object.values(A2A_SDK_TASK_STATE_NAMES)) {
      expect(A2A_PUBLIC_TASK_STATES).toContain(state);
    }
  });

  it("round-trips in both directions, so the two tables cannot disagree", () => {
    for (const [name, state] of Object.entries(A2A_SDK_TASK_STATE_NAMES)) {
      expect(a2aSdkTaskStateName(state)).toBe(name);
      expect(mapA2aSdkTaskStateName(name)).toBe(state);
    }
  });

  it("answers unknown for a state it has never met, and unknown is not terminal", () => {
    expect(mapA2aSdkTaskStateName("TASK_STATE_ASCENDED")).toBe("unknown");
    expect(mapA2aSdkTaskStateName(undefined)).toBe("unknown");
    expect(isTerminalA2aTaskState(mapA2aSdkTaskStateName("nonsense"))).toBe(false);
    expect(a2aSdkTaskStateName("unknown")).toBeNull();
  });
});

describe("reading a peer's message parts", () => {
  it("takes the text and leaves everything else alone", () => {
    const text = a2aSdkPartsText([
      { content: { $case: "text", value: "first" }, metadata: undefined, filename: "", mediaType: "" },
      { content: { $case: "data", value: { secret: 1 } }, metadata: undefined, filename: "", mediaType: "" },
      { content: { $case: "text", value: "second" }, metadata: undefined, filename: "", mediaType: "" },
    ]);
    expect(text).toBe("first\n\nsecond");
  });

  it("reports a file's shape and never its bytes", () => {
    const files = a2aSdkFileParts([
      {
        content: { $case: "raw", value: Buffer.from("abcd") },
        metadata: undefined,
        filename: "notes.txt",
        mediaType: "text/plain",
      },
      {
        content: { $case: "url", value: "https://peer.example/f" },
        metadata: undefined,
        filename: "linked",
        mediaType: "",
      },
    ]);
    expect(files[0]).toEqual({ name: "notes.txt", mediaType: "text/plain", length: 4 });
    expect(files[1]).toEqual({ name: "linked", uri: "https://peer.example/f" });
    expect(JSON.stringify(files)).not.toContain("abcd");
  });
});
