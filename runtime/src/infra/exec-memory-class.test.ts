import { describe, expect, it } from "vitest";
import { isAutoLightweightExecCommand, resolveExecMemoryClass } from "./exec-memory-class.js";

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
    expect(
      isAutoLightweightExecCommand({ command: "zfs send pool/snapshot", platform: "linux" }),
    ).toBe(false);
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
