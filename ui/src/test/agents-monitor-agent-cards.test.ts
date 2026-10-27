import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import { rosterName } from "@/lib/a2a-connections";
import { getAgentAvatarUrl, getAgentInitial } from "@/lib/agentAvatar";
import { AgentsMonitor } from "@/monitors/agents";

/**
 * An agent's name lives in one place, its own contact card (operator ruling,
 * 2026-10-27). `agents.list` sends that name as the row's `name`, always, and a
 * local agent's row names its card (`contactId`). The roster reads the name
 * from there alone, and a `contacts.changed` naming one of its agents' cards (a
 * rename on the Contacts page) reads the roster again, so the sidebar, the chat
 * header and the composer chip follow without a reload.
 *
 * The picture and emoji moved onto the card in the same round, for local and
 * imported agents alike: the row keeps `identity.avatarUrl` and
 * `identity.emoji`, projected from the card, and no longer sends
 * `identity.avatar` (the old workspace file name), which nothing reads. A new
 * picture on the card is the same `contacts.changed`, so the roster's face
 * follows it.
 */

type Rows = Array<Record<string, unknown>>;

function fakeGateway(rows: Rows) {
  const handlers = new Map<string, Set<(payload: unknown) => void>>();
  const request = vi.fn(async (method: string) => {
    if (method === "agents.list") {
      return { ok: true, payload: { defaultId: "main", mainKey: "agent:main:main", agents: rows } };
    }
    if (method === "agents.profiles") return { ok: true, payload: { profiles: [] } };
    return { ok: false, error: { message: `unstubbed: ${method}` } };
  });
  const gateway = {
    status: "connected",
    snapshot: undefined,
    httpBaseUrl: "",
    request,
    onStatus: () => () => {},
    on: (event: string, handler: (payload: unknown) => void) => {
      let set = handlers.get(event);
      if (!set) {
        set = new Set();
        handlers.set(event, set);
      }
      set.add(handler);
      return () => set.delete(handler);
    },
  } as unknown as GatewayClient;
  const emit = (event: string, payload: unknown) => {
    for (const handler of handlers.get(event) ?? []) handler(payload);
  };
  return { gateway, request, emit };
}

describe("the roster's name", () => {
  it("comes from the row's name alone, never an identity name", async () => {
    // An identity name is what a runtime from before the ruling still sent,
    // and the one that disagreed with the prompt ("Tester" on the page, "Easy"
    // in the prompt). The row's name is the card's.
    const { gateway } = fakeGateway([
      { id: "easy", name: "Tester", contactId: "contact_easy", identity: { name: "Easy", emoji: "E" } },
      { id: "main", name: "Ready" },
    ]);
    const monitor = new AgentsMonitor();
    monitor.start(gateway);
    await vi.waitFor(() => expect(monitor.data).not.toBeNull());

    const easy = monitor.data?.agents.find((agent) => agent.id === "easy");
    expect(easy?.name).toBe("Tester");
    expect(easy?.contactId).toBe("contact_easy");
    expect(easy?.identity?.emoji).toBe("E");
    expect(monitor.data?.agents.find((agent) => agent.id === "main")?.contactId).toBeUndefined();
    monitor.stop();
  });

  it("is what the initial and a share's name are drawn from", () => {
    const row = { id: "easy", name: "Tester", identity: { name: "Easy" } } as never;
    expect(getAgentInitial(row)).toBe("T");
    expect(rosterName(row)).toBe("Tester");
  });
});

describe("AgentsMonitor and its agents' cards", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function started(rows: Rows) {
    const fake = fakeGateway(rows);
    const monitor = new AgentsMonitor();
    monitor.start(fake.gateway);
    await vi.advanceTimersByTimeAsync(0);
    expect(monitor.data).not.toBeNull();
    const refresh = vi.spyOn(monitor, "refresh").mockResolvedValue();
    return { ...fake, monitor, refresh };
  }

  it("refreshes when its agent's card changes", async () => {
    const { monitor, refresh, emit } = await started([{ id: "easy", name: "Easy", contactId: "contact_easy" }]);
    emit("contacts.changed", { ids: ["contact_other", "contact_easy"] });
    await vi.advanceTimersByTimeAsync(300);
    expect(refresh).toHaveBeenCalledTimes(1);
    monitor.stop();
  });

  it("does not refresh for an unrelated contact", async () => {
    const { monitor, refresh, emit } = await started([{ id: "easy", name: "Easy", contactId: "contact_easy" }]);
    emit("contacts.changed", { ids: ["contact_bo"] });
    await vi.advanceTimersByTimeAsync(1000);
    expect(refresh).not.toHaveBeenCalled();
    monitor.stop();
  });
});

describe("the roster's face, from the agent's card", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const OLD = "/__avatars__/scout?v=1";
  const NEW = "/__avatars__/scout?v=2";

  function faceOf(monitor: AgentsMonitor, id: string): string {
    const agent = monitor.data?.agents.find((row) => row.id === id);
    expect(agent).toBeDefined();
    return getAgentAvatarUrl(agent!);
  }

  for (const [label, row] of [
    ["a local agent", { id: "scout", name: "Scout", contactId: "contact_scout" }],
    ["an imported agent", { id: "scout", name: "Scout", contactId: "contact_scout_imported" }],
  ] as const) {
    it(`changes when ${label}'s card gets a new picture`, async () => {
      const rows: Rows = [{ ...row, identity: { avatarUrl: OLD } }];
      const { gateway, emit } = fakeGateway(rows);
      const monitor = new AgentsMonitor();
      monitor.start(gateway);
      await vi.advanceTimersByTimeAsync(0);
      expect(faceOf(monitor, "scout")).toBe(OLD);

      // The picture is set on the card (the Contacts page, or an agent), and
      // the runtime's next roster projects it from there.
      rows[0] = { ...row, identity: { avatarUrl: NEW } };
      emit("contacts.changed", { ids: [row.contactId] });
      await vi.advanceTimersByTimeAsync(300);
      await vi.waitFor(() => expect(faceOf(monitor, "scout")).toBe(NEW));
      monitor.stop();
    });
  }

  it("is the generated face for an agent with no picture, whatever an older runtime's identity.avatar says", async () => {
    const { gateway } = fakeGateway([
      { id: "scout", name: "Scout", contactId: "contact_scout", identity: { avatar: "avatar.webp", emoji: "S" } },
    ]);
    const monitor = new AgentsMonitor();
    monitor.start(gateway);
    await vi.advanceTimersByTimeAsync(0);
    const face = faceOf(monitor, "scout");
    expect(face).toBe(getAgentAvatarUrl({ id: "scout" }));
    expect(face).toContain("/__avatars__/generated/");
    expect(face).not.toContain("avatar.webp");
    monitor.stop();
  });
});
