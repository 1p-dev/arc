import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DeliverSessionInputParams } from "../../agents/session-input/types.js";

const delivered: DeliverSessionInputParams[] = [];

vi.mock("../../agents/session-input/system-delivery.js", () => ({
  deliverSystemSessionInput: vi.fn(async (params: DeliverSessionInputParams) => {
    delivered.push(params);
    return { deliveryId: "delivery-1", status: "queued" };
  }),
  cancelSystemSessionInput: vi.fn(async () => ({ cancelled: false as const, reason: "missing" as const })),
}));

vi.mock("../../config/config.js", () => ({
  loadConfig: () => ({}),
}));

vi.mock("../../agents/agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/agent-scope.js")>()),
  resolveDefaultAgentId: () => "main",
}));

let snapshot: unknown = null;

vi.mock("../../infra/resource-monitor.js", () => ({
  getDiskSafeguardStatus: () => ({ active: false, triggerMounts: [] }),
  getResourceMonitorSnapshot: () => snapshot,
  isResourceSnapshotStale: () => false,
  requestResourceDiskRefresh: vi.fn(async () => {}),
}));

const { systemResourcesHandlers } = await import("./system-resources.js");

function invoke(params: Record<string, unknown> = {}) {
  let payload: Record<string, unknown> | undefined;
  const respond = (ok: boolean, body?: unknown) => {
    if (ok) {
      payload = body as Record<string, unknown>;
    }
  };
  const handler = systemResourcesHandlers["system.resources.cleanup.request"];
  return Promise.resolve(handler({ params, respond } as never as Parameters<typeof handler>[0])).then(() => payload);
}

function snapshotWith(attribution: Array<{ label: string; truncated: boolean }>) {
  return {
    disk: {
      mounts: [{ path: "/data/state", label: "state", totalBytes: 20e9, freeBytes: 2e9, fraction: 0.9 }],
      attribution: attribution.map((entry) => ({
        label: entry.label,
        path: `/data/state/${entry.label}`,
        bytes: 1e9,
        truncated: entry.truncated,
      })),
    },
  };
}

beforeEach(() => {
  delivered.length = 0;
  snapshot = snapshotWith([{ label: "workspace", truncated: false }]);
});

describe("system.resources.cleanup.request", () => {
  it("queues a typed system turn rather than a synthesised user turn", async () => {
    // A fake user turn would be indistinguishable from something the operator
    // typed, which matters a great deal when the turn goes on to delete files.
    const payload = await invoke();

    expect(delivered).toHaveLength(1);
    const [call] = delivered;
    expect(call.input.kind).toBe("system");
    expect(call.input).toMatchObject({ type: "storage-cleanup-requested" });
    expect(call.sessionKey).toBe("agent:main:main");
    expect(payload).toMatchObject({ delivered: true, agentId: "main", deliveryId: "delivery-1" });
  });

  it("points the agent at the allowlist skill and withholds blanket authority", async () => {
    await invoke();

    const text = delivered[0].input.text ?? "";
    expect(text).toContain("storage-cleanup");
    expect(text).toMatch(/allowlist/i);
    expect(text).toMatch(/ask before/i);
  });

  it("warns that a truncated category hides part of System", async () => {
    // Without this the agent reads the page's own figures as complete and can
    // conclude the space went somewhere it did not.
    snapshot = snapshotWith([
      { label: "workspace", truncated: true },
      { label: "sessions", truncated: false },
    ]);

    await invoke();

    const text = delivered[0].input.text ?? "";
    expect(text).toContain("workspace");
    expect(text).toMatch(/larger than the page shows/);
    expect(text).not.toContain("sessions,");
  });

  it("still delivers when the disk reading is unavailable", async () => {
    // Fail-open matches the rest of the monitor: an unknown reading must not
    // strand an operator who is looking at a full disk.
    snapshot = null;

    const payload = await invoke();

    expect(payload).toMatchObject({ delivered: true });
    expect(delivered[0].input.text).toMatch(/unavailable/i);
  });

  it("targets an explicit session when the caller names one", async () => {
    await invoke({ sessionKey: "agent:main:aa:1234", agentId: "main" });

    expect(delivered[0].sessionKey).toBe("agent:main:aa:1234");
  });

  it("dedupes a double press but not a genuine second request", async () => {
    await invoke();
    await invoke();
    const keys = delivered.map((call) => call.idempotencyKey);
    expect(keys[0]).toBe(keys[1]);

    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    await invoke();
    expect(delivered[2].idempotencyKey).not.toBe(keys[0]);
    vi.restoreAllMocks();
  });
});
