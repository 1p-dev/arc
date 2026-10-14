/**
 * `searchFlowRuntime` (chunk 20 pins, 2026-08-30).
 *
 * The `triggers` provider behind `context_search`: it answers "what is feeding
 * events into this install?" and "what is listening, and what is broken?" from
 * two different tables under ONE provider key, so a query like "zendesk
 * webhook" surfaces the provider AND every flow subscribed to its events in one
 * place. It had no coverage at all -- the only two files naming it were a seam
 * parity list asserting it is NOT on the seam, and a comment.
 *
 * Re-homed from chunk 17 to chunk 20 by coordinator ruling 2026-08-30 and moved
 * in the commit after these pins were written; they read the same either side.
 *
 * Both readers are doubled at the REAL runtime modules, not at the
 * `player-one-flowdown-tools` seam, so the same doubles bite after the move.
 * `getAllFlowTriggerSubscriptions` was reached through a one-line re-export in
 * `plugin/src/flowTriggerRuntime.ts` when these were written, itself a
 * re-export of the runtime module doubled here, so the doubles bit through the
 * chain then and directly now.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const listFlowProviders = vi.hoisted(() => vi.fn());
const getAllFlowTriggerSubscriptions = vi.hoisted(() => vi.fn());

vi.mock("../../runtime/src/flowdown/store/provider-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/flowdown/store/provider-registry.js")>()),
  listFlowProviders,
}));
vi.mock("../../runtime/src/flowdown/list.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/flowdown/list.js")>()),
  getAllFlowTriggerSubscriptions,
}));

import { searchFlowRuntime } from "../../runtime/src/flowdown/runtime-search.js";

function provider(overrides: Record<string, unknown> = {}) {
  return {
    id: "prov-1",
    name: "Zendesk Support",
    workspaceId: "ws-1",
    kind: "webhook",
    state: "active",
    description: "Inbound tickets from the support desk",
    lastError: null,
    ...overrides,
  };
}

function subscription(overrides: Record<string, unknown> = {}) {
  return {
    id: "sub-1",
    subscriptionId: "sub-1",
    flowName: "Triage Tickets",
    workspaceId: "ws-1",
    type: "event",
    state: "active",
    fireCount: 12,
    lastError: null,
    declaration: { eventType: "zendesk.ticket.created" },
    ...overrides,
  };
}

beforeEach(() => {
  listFlowProviders.mockReset().mockReturnValue([]);
  getAllFlowTriggerSubscriptions.mockReset().mockResolvedValue([]);
});

describe("searchFlowRuntime query handling", () => {
  it("returns nothing for an empty query, without reading either table", async () => {
    expect(await searchFlowRuntime("")).toEqual([]);
    expect(listFlowProviders).not.toHaveBeenCalled();
    expect(getAllFlowTriggerSubscriptions).not.toHaveBeenCalled();
  });

  it("returns nothing for a query that tokenises to nothing", async () => {
    // Punctuation alone is not a search; without this the scorer divides by a
    // zero-length query.
    expect(await searchFlowRuntime("--- ...")).toEqual([]);
    expect(listFlowProviders).not.toHaveBeenCalled();
  });

  it("passes a workspace filter to BOTH tables, and omits it when absent", async () => {
    await searchFlowRuntime("zendesk", { workspaceId: "ws-7" });
    expect(listFlowProviders).toHaveBeenCalledWith({ workspaceId: "ws-7" });
    expect(getAllFlowTriggerSubscriptions).toHaveBeenCalledWith({ workspaceId: "ws-7" });

    listFlowProviders.mockClear();
    getAllFlowTriggerSubscriptions.mockClear();
    await searchFlowRuntime("zendesk");
    // An empty object, not undefined: the readers treat a missing filter as
    // "every workspace", and passing `{workspaceId: undefined}` would too, but
    // only one of those is what the callers have always sent.
    expect(listFlowProviders).toHaveBeenCalledWith({});
    expect(getAllFlowTriggerSubscriptions).toHaveBeenCalledWith({});
  });
});

describe("searchFlowRuntime results", () => {
  it("returns both kinds under one call, each with its own shape", async () => {
    listFlowProviders.mockReturnValue([provider()]);
    getAllFlowTriggerSubscriptions.mockResolvedValue([subscription()]);

    const hits = await searchFlowRuntime("zendesk");
    const byKind = Object.fromEntries(hits.map((h) => [h.kind, h]));

    // One query, two tables, one answer: this is the whole point of the
    // provider key.
    expect(Object.keys(byKind).sort()).toEqual(["provider", "trigger"]);
    expect(byKind.provider).toMatchObject({
      kind: "provider",
      id: "prov-1",
      name: "Zendesk Support",
      workspaceId: "ws-1",
      providerKind: "webhook",
      state: "active",
      description: "Inbound tickets from the support desk",
      lastError: null,
    });
    expect(byKind.trigger).toMatchObject({
      kind: "trigger",
      id: "sub-1",
      flowName: "Triage Tickets",
      workspaceId: "ws-1",
      triggerType: "event",
      state: "active",
      fireCount: 12,
      lastError: null,
      binding: "zendesk.ticket.created",
    });
  });

  it("renders a null provider description as an empty string, not as null", async () => {
    listFlowProviders.mockReturnValue([provider({ description: null })]);
    const [hit] = await searchFlowRuntime("zendesk");
    expect(hit).toMatchObject({ kind: "provider", description: "" });
  });

  it("drops everything the query does not match", async () => {
    listFlowProviders.mockReturnValue([provider(), provider({ id: "prov-2", name: "Stripe", description: "payments", kind: "poller" })]);
    const hits = await searchFlowRuntime("zendesk");
    expect(hits.map((h) => h.id)).toEqual(["prov-1"]);
  });

  it("sorts by score across both kinds and caps at the limit", async () => {
    listFlowProviders.mockReturnValue([
      provider({ id: "weak", name: "Support desk", description: "zendesk mentioned only here" }),
      provider({ id: "strong", name: "Zendesk", description: "" }),
    ]);
    getAllFlowTriggerSubscriptions.mockResolvedValue([
      subscription({ id: "sub-weak", flowName: "Triage", declaration: { eventType: "zendesk.ticket" } }),
    ]);

    const all = await searchFlowRuntime("zendesk");
    // A name match outranks a description match and a binding match, whichever
    // table it came from -- the two kinds are ranked together, not appended.
    expect(all[0]!.id).toBe("strong");
    expect(all.length).toBe(3);

    const capped = await searchFlowRuntime("zendesk", {}, 1);
    expect(capped.map((h) => h.id)).toEqual(["strong"]);
  });

  it("defaults the limit to five", async () => {
    listFlowProviders.mockReturnValue(
      Array.from({ length: 8 }, (_, i) => provider({ id: `p${i}`, name: `Zendesk ${i}` })),
    );
    expect(await searchFlowRuntime("zendesk")).toHaveLength(5);
  });

  it("matches on a stem, so a query in another form still finds the row", async () => {
    listFlowProviders.mockReturnValue([provider({ name: "Ticket listener", description: "" })]);
    // "listening" and "listener" share a Snowball stem; a substring match would
    // find neither from the other.
    expect(await searchFlowRuntime("listening")).toHaveLength(1);
  });

  it("finds a broken subscription by the text of its own error", async () => {
    getAllFlowTriggerSubscriptions.mockResolvedValue([
      subscription({ lastError: "certificate expired", declaration: { eventType: "x.y" } }),
    ]);
    const [hit] = await searchFlowRuntime("certificate");
    // This is the "where are the broken subscriptions?" question the provider
    // exists to answer.
    expect(hit).toMatchObject({ kind: "trigger", lastError: "certificate expired" });
  });
});

describe("searchFlowRuntime binding summaries", () => {
  async function bindingFor(declaration: Record<string, unknown>, type = "event"): Promise<string> {
    getAllFlowTriggerSubscriptions.mockResolvedValue([
      subscription({ flowName: "Findme", declaration, type }),
    ]);
    const [hit] = await searchFlowRuntime("findme");
    return (hit as { binding: string }).binding;
  }

  it("joins the parts it recognises, in a fixed order", async () => {
    expect(await bindingFor({
      eventType: "ticket.created",
      route: "/hooks/zendesk",
      cron: "0 * * * *",
      channel: "support",
      path: "flows/triage.flow.md",
    })).toBe("ticket.created /hooks/zendesk cron:0 * * * * channel:support flows/triage.flow.md");
  });

  it("labels a cron and a channel so the value is not mistaken for prose", async () => {
    expect(await bindingFor({ cron: "*/5 * * * *" })).toBe("cron:*/5 * * * *");
    expect(await bindingFor({ channel: "ops" })).toBe("channel:ops");
  });

  it("names the provider only when nothing more specific is known", async () => {
    expect(await bindingFor({ provider: "imap" })).toBe("provider:imap");
    // With a real binding beside it the provider name is redundant noise.
    expect(await bindingFor({ eventType: "mail.received", provider: "imap" })).toBe("mail.received");
  });

  it("falls back to the subscription type when the declaration says nothing", async () => {
    expect(await bindingFor({}, "manual")).toBe("manual");
  });
});
