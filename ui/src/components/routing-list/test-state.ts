import type { TestState } from "./types";

/** A test that has answered, pass or fail: what the row's status line draws. Testing and idle draw nothing there. */
export function testAnswered(state: TestState | undefined): state is Extract<TestState, { status: "ok" | "fail" }> {
  return state?.status === "ok" || state?.status === "fail";
}
