import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { registerContextEngine, type ContextEngine } from "../../context-engine/index.js";
import { resolveEmbeddedContextEngineForAgent } from "./context-engine-policy.js";

const factory = vi.fn<() => ContextEngine>();
const engineId = "engram-context-policy-test-engine";

function configuredEngine(): ContextEngine {
  return {
    info: { id: engineId, name: "Configured test engine" },
    ingest: vi.fn(async () => ({ ingested: false })),
    assemble: vi.fn(async ({ messages }) => ({ messages, estimatedTokens: 0 })),
    compact: vi.fn(async () => ({ ok: true, compacted: false })),
  };
}

describe("embedded context-engine policy", () => {
  beforeAll(() => {
    expect(registerContextEngine(engineId, factory)).toEqual({ ok: true });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    factory.mockImplementation(configuredEngine);
  });

  it("uses the core legacy engine for Engram without constructing the configured engine", async () => {
    const engine = await resolveEmbeddedContextEngineForAgent({
      agentId: "engram",
      config: { plugins: { slots: { contextEngine: engineId } } } as never,
    });

    expect(engine.info.id).toBe("legacy");
    expect(factory).not.toHaveBeenCalled();
  });

  it("retains configured context-engine resolution for ordinary agents", async () => {
    const config = { plugins: { slots: { contextEngine: engineId } } } as never;
    const engine = await resolveEmbeddedContextEngineForAgent({ agentId: "main", config });

    expect(factory).toHaveBeenCalledOnce();
    expect(engine.info.id).toBe(engineId);
  });
});
