/**
 * Contacts through the plugin harness -- the premise #414 called untestable.
 *
 * Nothing about contacts was hard to test; it was unreachable. The store
 * already ships `setDbPathForTests(":memory:")` with a documented per-test
 * lifecycle whose comment references vitest singleFork, so the seam was built
 * for a runner that could not resolve the plugin's imports. With the harness
 * supplying that resolution, these run against the REAL store: real SQLite
 * (in memory), real registration, real handlers. Only the runtime API surface
 * is faked, because that is the host boundary.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeOrchestrationDb as closeDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../../easy-db/orchestration-store.js";
import { registerContactsGateway } from "./contactsGateway.js";

type Handler = (ctx: {
  params: unknown;
  respond: (ok: boolean, data: Record<string, unknown>) => void;
}) => Promise<void> | void;

/** Capture what the module registers, then drive the handlers directly. */
function registerAndCapture(): Map<string, Handler> {
  const handlers = new Map<string, Handler>();
  const api = {
    registerGatewayMethod: (method: string, handler: Handler) => handlers.set(method, handler),
  };
  registerContactsGateway(api as never);
  return handlers;
}

async function call(handlers: Map<string, Handler>, method: string, params: unknown) {
  const handler = handlers.get(method);
  if (!handler) {
    throw new Error(`no handler registered for ${method}`);
  }
  let result: { ok: boolean; data: Record<string, unknown> } | undefined;
  await handler({
    params,
    respond: (ok, data) => {
      result = { ok, data };
    },
  });
  if (!result) {
    throw new Error(`${method} never responded`);
  }
  return result;
}

beforeEach(() => {
  setDbPathForTests(":memory:");
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
});

describe("contacts gateway (through the plugin harness)", () => {
  it("registers the list verbs it claims to own", () => {
    const handlers = registerAndCapture();
    for (const method of [
      "contacts.lists.list",
      "contacts.lists.get",
      "contacts.lists.getByName",
      "contacts.lists.create",
      "contacts.lists.update",
    ]) {
      expect(handlers.has(method), `${method} was not registered`).toBe(true);
    }
  });

  it("creates a list and reads it back by name, through the real store", async () => {
    const handlers = registerAndCapture();

    const created = await call(handlers, "contacts.lists.create", { name: "Suppliers" });
    expect(created.ok, JSON.stringify(created.data)).toBe(true);
    const list = created.data.list as { id: string; name: string };
    expect(list.name).toBe("Suppliers");
    expect(list.id).toBeTruthy();

    // The round trip is the point: a created row is findable by the name the
    // caller used, through a separate verb and a separate query.
    const found = await call(handlers, "contacts.lists.getByName", { name: "Suppliers" });
    expect(found.ok).toBe(true);
    expect((found.data.list as { id: string }).id).toBe(list.id);
  });

  it("validation refuses a nameless list, and says which field", async () => {
    const handlers = registerAndCapture();
    const result = await call(handlers, "contacts.lists.create", {});
    expect(result.ok).toBe(false);
    expect(result.data.error).toBe("missing_field");
    expect(String(result.data.message)).toContain("name");
  });

  it("a miss is a not_found, not an empty success", async () => {
    const handlers = registerAndCapture();
    const result = await call(handlers, "contacts.lists.getByName", { name: "nothing-here" });
    // The distinction matters to every caller: absent must not read as an
    // empty result that succeeded.
    expect(result.ok).toBe(false);
    expect(result.data.error).toBe("not_found");
  });

  it("records the Contacts page's verify and unverify as the operator's", async () => {
    const handlers = registerAndCapture();
    const created = await call(handlers, "contacts.create", { displayName: "Betsy", kind: "external" });
    expect(created.ok, JSON.stringify(created.data)).toBe(true);
    const contactId = (created.data.contact as { id: string }).id;
    const added = await call(handlers, "contacts.channels.add", {
      contactId,
      channel: "email",
      address: "betsy@example.test",
      verified: true,
      verifiedBy: "platform",
    });
    expect(added.ok, JSON.stringify(added.data)).toBe(true);
    const channel = added.data.channel as { id: string; verifiedBy: string | null };
    expect(channel.verifiedBy).toBe("operator");

    const cleared = await call(handlers, "contacts.channels.update", { id: channel.id, verified: false });
    expect(cleared.ok, JSON.stringify(cleared.data)).toBe(true);
    expect(cleared.data.channel).toMatchObject({ verified: false, verifiedBy: "operator" });
  });
});
