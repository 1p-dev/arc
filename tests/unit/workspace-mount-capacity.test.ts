import { describe, expect, it } from "vitest";

import {
  assessWorkspaceMountCapacity,
  WORKSPACE_MOUNT_CAPACITY_BLOCK_FRACTION,
  WORKSPACE_MOUNT_CAPACITY_WARNING_FRACTION,
} from "../../plugin/src/tools/workspace-mounts.js";

describe("workspace mount capacity thresholds", () => {
  it("warns only above 20% of available space", () => {
    expect(assessWorkspaceMountCapacity(20, 100)).toEqual({
      decision: "ok",
      fractionOfAvailable: WORKSPACE_MOUNT_CAPACITY_WARNING_FRACTION,
    });
    expect(assessWorkspaceMountCapacity(21, 100)).toEqual({
      decision: "warn",
      fractionOfAvailable: 0.21,
    });
  });

  it("blocks at 95% of available space", () => {
    expect(assessWorkspaceMountCapacity(94, 100).decision).toBe("warn");
    expect(assessWorkspaceMountCapacity(95, 100)).toEqual({
      decision: "block",
      fractionOfAvailable: WORKSPACE_MOUNT_CAPACITY_BLOCK_FRACTION,
    });
    expect(assessWorkspaceMountCapacity(150, 100).decision).toBe("block");
    expect(assessWorkspaceMountCapacity(0, 0).decision).toBe("block");
  });
});
