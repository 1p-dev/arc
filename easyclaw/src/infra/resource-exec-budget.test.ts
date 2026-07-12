import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import {
  applyExecNodeHeap,
  resolveExecMemoryBudget,
  resolveExecMemoryConfig,
} from "./resource-exec-budget.js";

const MIB = 1024 * 1024;

describe("exec memory budget", () => {
  it("defaults to 25% of the container with a 512 MiB floor and 1.5 GiB ceiling", () => {
    expect(resolveExecMemoryBudget({ containerLimitBytes: 6 * 1024 * MIB })).toEqual({
      memoryLimitBytes: 1536 * MIB,
      nodeHeapMiB: 1152,
      sampleMilliseconds: 500,
    });
    expect(resolveExecMemoryBudget({ containerLimitBytes: 1024 * MIB })?.memoryLimitBytes).toBe(
      512 * MIB,
    );
  });

  it("is fail-open without a real container limit and supports a kill switch", () => {
    expect(resolveExecMemoryBudget({ containerLimitBytes: null })).toBeNull();
    const cfg = { resources: { exec: { enabled: false } } } as unknown as OpenClawConfig;
    expect(resolveExecMemoryBudget({ cfg, containerLimitBytes: 6 * 1024 * MIB })).toBeNull();
  });

  it("reads bounded overrides", () => {
    const cfg = {
      resources: {
        exec: {
          memoryFraction: 0.4,
          minMemoryMiB: 256,
          maxMemoryMiB: 2048,
          nodeHeapMiB: 640,
          sampleMilliseconds: 250,
        },
      },
    } as unknown as OpenClawConfig;
    expect(resolveExecMemoryConfig(cfg)).toMatchObject({
      memoryFraction: 0.4,
      minMemoryMiB: 256,
      maxMemoryMiB: 2048,
      nodeHeapMiB: 640,
      sampleMilliseconds: 250,
    });
  });

  it("replaces the gateway Node heap while preserving unrelated Node options", () => {
    const env = { NODE_OPTIONS: "--trace-warnings --max-old-space-size=2400" };
    applyExecNodeHeap(env, 768);
    expect(env.NODE_OPTIONS).toBe("--trace-warnings --max-old-space-size=768");
  });
});
