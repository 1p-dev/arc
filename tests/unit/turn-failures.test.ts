import { describe, expect, it } from "vitest";
import { detectToolFailure } from "../../easyclaw/src/agents/memory/turn-failures.js";

describe("detectToolFailure expected guard outcomes", () => {
  it("treats a workspace traversal rejection as non-learnable", () => {
    expect(
      detectToolFailure({
        details: {
          status: "error",
          error: "workspace_read_file_failed",
          message: "invalid_workspace_path",
        },
      }),
    ).toEqual({
      summary: "invalid_workspace_path",
      exploratory: true,
    });
  });

  it("treats a locked Flowdown compile plan as non-learnable", () => {
    expect(
      detectToolFailure({
        details: {
          status: "error",
          error: "flowdown_compile_plan_locked",
          message: "The Flowdown plan.md is locked because it is the compiler's bound context.",
        },
      }),
    ).toEqual({
      summary: "The Flowdown plan.md is locked because it is the compiler's bound context.",
      exploratory: true,
    });
  });

  it("keeps genuine workspace failures learnable", () => {
    expect(
      detectToolFailure({
        result: {
          status: "error",
          error: "workspace_read_file_failed",
          message: "permission denied",
        },
      }),
    ).toEqual({
      summary: "permission denied",
      exploratory: false,
    });
  });
});
