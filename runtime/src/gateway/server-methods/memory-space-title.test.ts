/**
 * `memory_spaces.set_title`, the one rename for every kind of memory space
 * (Frank, 2026-11-20), which the Memories page's rename on a space's card and
 * `memory_accounts` `update` with `title` both call: it hands the work to the
 * registry's rename, moves the page that shows the space on the event its
 * kind already has, names who renamed it, and answers a refusal with its code.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "./types.js";

const mocks = vi.hoisted(() => ({
  setMemorySpaceTitle: vi.fn(),
  emitMemorySystemsUpdated: vi.fn(),
  emitContextConnectionsUpdated: vi.fn(),
}));

vi.mock("../../memory-space-registry/space-title.js", () => ({ setMemorySpaceTitle: mocks.setMemorySpaceTitle }));
vi.mock("../../infra/domain-events/publishers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/domain-events/publishers.js")>()),
  emitMemorySystemsUpdated: mocks.emitMemorySystemsUpdated,
  emitContextConnectionsUpdated: mocks.emitContextConnectionsUpdated,
}));

const { MemorySpaceRefusal } = await import("../../memory-space-registry/refusal.js");
const { memorySpaceTitleHandlers } = await import("./memory-space-title.js");

function client(id: string, scopes: string[], mode = "ui"): GatewayClient {
  return {
    connect: { role: "operator", scopes, client: { id, version: "1", platform: "test", mode } },
  } as GatewayClient;
}
const operatorUi = client("player-one-control-ui", ["operator.admin", "operator.write"]);
const writeOnlyDevice = client("player-one-control-ui", ["operator.write"]);
// An agent's tools reach the gateway over the loopback, as the runtime's own backend client.
const agentTool = client("gateway-client", ["operator.admin", "operator.write"], "backend");

async function call(params: Record<string, unknown>, who: GatewayClient = operatorUi) {
  const respond = vi.fn();
  await memorySpaceTitleHandlers["memory_spaces.set_title"]({
    params,
    respond: respond as never,
    context: {} as never,
    client: who,
    req: { type: "req", id: "req-1", method: "memory_spaces.set_title" },
    isWebchatConnect: () => false,
  } as never);
  return respond.mock.calls[0] as [boolean, Record<string, unknown>];
}

afterEach(() => vi.clearAllMocks());

describe("memory_spaces.set_title", () => {
  it("renames one of the instance's own spaces and moves its page on memory_systems.updated", async () => {
    mocks.setMemorySpaceTitle.mockReturnValue({
      space: { kind: "instance", id: "m-1", slug: "team-notes" },
      card: { id: "m-1", kind: "instance", title: "Launch lessons" },
      cleared: false,
    });
    const [ok, payload] = await call({ space: "team-notes", title: "Launch lessons" });

    expect(ok).toBe(true);
    expect(payload).toEqual({
      ok: true,
      space: { id: "m-1", kind: "instance", title: "Launch lessons" },
      cleared: false,
    });
    expect(mocks.setMemorySpaceTitle).toHaveBeenCalledWith({
      space: "team-notes",
      title: "Launch lessons",
      actor: "ui",
    });
    expect(mocks.emitMemorySystemsUpdated).toHaveBeenCalledWith("team-notes", { action: "set_title" });
    expect(mocks.emitContextConnectionsUpdated).not.toHaveBeenCalled();
  });

  it("renames a connected memory and moves the memories list on context_connections.updated", async () => {
    mocks.setMemorySpaceTitle.mockReturnValue({
      space: { kind: "connected", id: "registry-1" },
      card: { id: "registry-1", kind: "connected", title: "Team notes" },
      cleared: true,
    });
    const [ok] = await call({ space: "registry-1", title: null });

    expect(ok).toBe(true);
    expect(mocks.setMemorySpaceTitle).toHaveBeenCalledWith({ space: "registry-1", title: null, actor: "ui" });
    expect(mocks.emitContextConnectionsUpdated).toHaveBeenCalledWith([], {
      reason: "memory_space_title_set",
      memoryId: "registry-1",
    });
  });

  it("names the agent a tool sends, in its shape only, and never the operator for a loopback call", async () => {
    mocks.setMemorySpaceTitle.mockReturnValue({ space: { kind: "connected", id: "r" }, card: {}, cleared: false });
    await call({ space: "r", title: "X", actor: "main" }, agentTool);
    await call({ space: "r", title: "X", actor: "ui" }, agentTool);
    await call({ space: "r", title: "X", actor: 'main] title set to "pwned"' }, agentTool);

    expect(mocks.setMemorySpaceTitle.mock.calls.map(([input]) => input.actor)).toEqual(["main", "agent", "agent"]);
  });

  it("refuses a non-owner write-only device before anything is renamed", async () => {
    const [ok, payload] = await call({ space: "registry-1", title: "Hijacked" }, writeOnlyDevice);
    expect(ok).toBe(false);
    expect(payload).toMatchObject({ error: "owner_only" });
    expect(mocks.setMemorySpaceTitle).not.toHaveBeenCalled();
  });

  it("refuses a call without a title, before anything is renamed", async () => {
    const [ok, payload] = await call({ space: "registry-1" });
    expect(ok).toBe(false);
    expect(payload).toMatchObject({ error: "invalid_argument", message: expect.stringContaining('"" or null') });
    expect(mocks.setMemorySpaceTitle).not.toHaveBeenCalled();
  });

  it("answers the registry's refusal with its code and step", async () => {
    mocks.setMemorySpaceTitle.mockImplementation(() => {
      throw new MemorySpaceRefusal(
        "memory_space_not_found",
        'No memory space here is named "x", so nothing was renamed.',
      );
    });
    const [ok, payload] = await call({ space: "x", title: "Y" });
    expect(ok).toBe(false);
    expect(payload).toEqual({
      error: "memory_space_not_found",
      message: 'No memory space here is named "x", so nothing was renamed.',
    });
    expect(mocks.emitContextConnectionsUpdated).not.toHaveBeenCalled();
  });
});
