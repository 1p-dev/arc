import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emitContactsChanged } from "../../flowdown/runtime/contact-events.js";
import { createGatewayBroadcaster } from "../server-broadcast.js";
import {
  CONTACTS_CHANGED_COALESCE_MS,
  CONTACTS_CHANGED_EVENT,
  CONTACTS_CHANGED_MAX_IDS,
  wireContactsChangedEvents,
} from "./contacts-events.js";
import type { GatewayWsClient } from "./ws-types.js";

/**
 * Contacts changed: the operator's pages hear the ids, once per burst, in
 * frames no bigger than one re-read takes.
 */

let stop: () => void = () => {};
let sent: Array<{ event: string; payload: unknown }> = [];

beforeEach(() => {
  vi.useFakeTimers();
  sent = [];
  stop = wireContactsChangedEvents({ broadcast: (event, payload) => sent.push({ event, payload }) });
});

afterEach(() => {
  stop();
  vi.useRealTimers();
});

describe("contacts.changed", () => {
  it("gathers a burst into one frame of ids, each id once", () => {
    emitContactsChanged(["contact_a"]);
    emitContactsChanged(["contact_b", "contact_a"]);
    expect(sent).toEqual([]);

    vi.advanceTimersByTime(CONTACTS_CHANGED_COALESCE_MS);
    expect(sent).toEqual([{ event: CONTACTS_CHANGED_EVENT, payload: { ids: ["contact_a", "contact_b"] } }]);
    expect(CONTACTS_CHANGED_EVENT).toBe("contacts.changed");

    // The next change is the next frame.
    emitContactsChanged(["contact_c"]);
    vi.advanceTimersByTime(CONTACTS_CHANGED_COALESCE_MS);
    expect(sent.at(-1)).toEqual({ event: CONTACTS_CHANGED_EVENT, payload: { ids: ["contact_c"] } });
  });

  it("splits a burst bigger than one re-read into frames of at most that many ids", () => {
    const ids = Array.from({ length: CONTACTS_CHANGED_MAX_IDS + 3 }, (_, index) => `contact_${index}`);
    emitContactsChanged(ids);
    vi.advanceTimersByTime(CONTACTS_CHANGED_COALESCE_MS);
    expect(sent.map((frame) => (frame.payload as { ids: string[] }).ids.length)).toEqual([CONTACTS_CHANGED_MAX_IDS, 3]);
    expect(sent.flatMap((frame) => (frame.payload as { ids: string[] }).ids)).toEqual(ids);
  });

  it("stops when the gateway closes, and a gathered burst is not sent after it", () => {
    emitContactsChanged(["contact_a"]);
    stop();
    vi.advanceTimersByTime(CONTACTS_CHANGED_COALESCE_MS * 2);
    emitContactsChanged(["contact_b"]);
    vi.advanceTimersByTime(CONTACTS_CHANGED_COALESCE_MS * 2);
    expect(sent).toEqual([]);
  });
});

describe("contacts.changed scope", () => {
  function connection(role: string, scopes: string[]) {
    const socket = { bufferedAmount: 0, send: vi.fn(), close: vi.fn() };
    const client = {
      socket: socket as unknown as GatewayWsClient["socket"],
      connect: { role, scopes } as unknown as GatewayWsClient["connect"],
      connId: `conn-${role}-${scopes.join("+") || "none"}`,
    } as GatewayWsClient;
    return { client, socket };
  }

  it("reaches operators who may read contacts, and no read-only operator or node", () => {
    const writer = connection("operator", ["operator.write"]);
    const admin = connection("operator", ["operator.admin"]);
    const reader = connection("operator", ["operator.read"]);
    const node = connection("node", []);
    const { broadcast } = createGatewayBroadcaster({
      clients: new Set([writer.client, admin.client, reader.client, node.client]),
    });

    broadcast(CONTACTS_CHANGED_EVENT, { ids: ["contact_a"] });

    expect(writer.socket.send).toHaveBeenCalledTimes(1);
    expect(admin.socket.send).toHaveBeenCalledTimes(1);
    // `contacts.list` asks the write scope, so the ids would tell them nothing.
    expect(reader.socket.send).not.toHaveBeenCalled();
    expect(node.socket.send).not.toHaveBeenCalled();
  });
});
