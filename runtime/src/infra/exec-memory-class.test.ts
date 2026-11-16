import { describe, expect, it } from "vitest";
import {
  isAutoLightweightExecCommand,
  resolveExecMemoryClass,
  resolveExplicitExecMemoryMiB,
} from "./exec-memory-class.js";

describe("exec memory class", () => {
  it("classifies common low-memory command chains and pipelines as lightweight", () => {
    expect(
      isAutoLightweightExecCommand({
        command: "echo ok; zpool list; zfs list -t snapshot; df -h | grep data",
        platform: "linux",
      }),
    ).toBe(true);
  });

  it("unwraps a timeout around ssh", () => {
    expect(
      isAutoLightweightExecCommand({
        command: "timeout 800 ssh host echo ok",
        platform: "linux",
      }),
    ).toBe(true);
  });

  it("fails closed when any segment may be heavy", () => {
    expect(
      isAutoLightweightExecCommand({
        command: "printf '%s\\n' input | node process.mjs",
        platform: "linux",
      }),
    ).toBe(false);
    expect(isAutoLightweightExecCommand({ command: "zfs send pool/snapshot", platform: "linux" })).toBe(false);
  });

  it("honours explicit overrides", () => {
    expect(
      resolveExecMemoryClass({
        requested: "standard",
        command: "ssh host true",
        platform: "linux",
      }),
    ).toBe("standard");
    expect(
      resolveExecMemoryClass({
        requested: "lightweight",
        command: "node process.mjs",
        platform: "linux",
      }),
    ).toBe("lightweight");
  });
});

describe("explicit memoryMiB cap (#99)", () => {
  it("takes a whole number of MiB and leaves the bounds to admission", () => {
    expect(resolveExplicitExecMemoryMiB(240)).toBe(240);
    expect(resolveExplicitExecMemoryMiB(240.9)).toBe(240);
    // Below the 128 MiB floor is still a cap: admission raises it.
    expect(resolveExplicitExecMemoryMiB(64)).toBe(64);
  });

  it.each([undefined, null, 0, 0.5, -5, Number.NaN, Number.POSITIVE_INFINITY, 1.7e302, "256"])(
    "treats %s as no explicit cap",
    (value) => {
      expect(resolveExplicitExecMemoryMiB(value)).toBeUndefined();
    },
  );
});
