import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readContactTrust } from "../../../flowdown/runtime/contact-trust.js";
import { addChannel, createContact, OPERATOR_VERIFIER } from "../../../flowdown/runtime/contacts.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../../player-one-db/orchestration-store.js";
import { authorizeOperatorScopesForMethod } from "../../method-scopes.js";
import { AGENT_TOOL_CLIENT_DISPLAY_NAME, GATEWAY_CLIENT_IDS } from "../../protocol/client-info.js";
import type { GatewayClient } from "../../server-methods/types.js";

const OWN_CHAT = "agent:main:aa:own-chat";
const CONTACTS_CHAT = "agent:main:telegram:bot:direct:4155550199";

const index = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>> }));

vi.mock("../../../agents/team-chat/trusted-contact.js", () => ({
  isOperatorsOwnChat: (sessionKey: string) => sessionKey.includes(":aa:"),
}));
vi.mock("../../../chat-catalog/session-index.js", () => ({
  sessionIndexList: (options: {
    dashboardKeysOnly?: boolean;
    isPinned?: boolean;
    sessionKeys?: string[];
    limit: number;
  }) =>
    index.rows
      .filter(
        (row) => !options.dashboardKeysOnly || /^agent:[^:]+:(aa|dashboard|webchat):/.test(String(row.sessionKey)),
      )
      .filter((row) => options.isPinned === undefined || Boolean(row.isPinned) === options.isPinned)
      .filter((row) => !options.sessionKeys || options.sessionKeys.includes(String(row.sessionKey)))
      .slice(0, options.limit),
}));

const { registerContactsTrustGateway } = await import("./contactsTrustGateway.js");

type Handler = Parameters<Parameters<typeof registerContactsTrustGateway>[0]>[1];
const handlers = new Map<string, Handler>();
registerContactsTrustGateway((method, handler) => void handlers.set(method, handler));

function client(id: string, scopes: string[], displayName?: string): GatewayClient {
  return { connect: { role: "operator", scopes, client: { id, mode: "ui", displayName } } } as unknown as GatewayClient;
}
const OWNER = client(GATEWAY_CLIENT_IDS.CONTROL_UI, ["operator.admin", "operator.write"]);

function call(method: "get" | "set", params: unknown, caller: GatewayClient | null = OWNER) {
  let answer: { ok: boolean; data: Record<string, unknown> } | undefined;
  handlers.get(`contacts.trust.${method}`)!({
    params,
    client: caller,
    respond: (ok, data) => {
      answer = { ok, data };
    },
  });
  return answer!;
}

let contactId = "";

beforeEach(() => {
  index.rows = [
    { sessionKey: OWN_CHAT, agentId: "main", title: "Planning" },
    { sessionKey: CONTACTS_CHAT, agentId: "main", title: "Somebody" },
  ];
  setOrchestrationDbPathForTests(":memory:");
  contactId = createContact({ displayName: "Robin Example", kind: "external" }).id;
  addChannel({
    contactId,
    channel: "telegram",
    address: "4155550100",
    verified: true,
    verifiedBy: OPERATOR_VERIFIER,
  });
});
afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
});

describe("contacts.trust", () => {
  it("turns the switch on for one of the operator's own chats, and off", () => {
    expect(call("get", { contactId })).toEqual({
      ok: true,
      data: {
        contactId,
        trusted: false,
        available: true,
        suggestedSessionKey: OWN_CHAT,
        chats: [{ sessionKey: OWN_CHAT, agentId: "main", title: "Planning" }],
      },
    });
    expect(call("set", { contactId, trusted: true, messageSessionKey: OWN_CHAT }).data).toMatchObject({
      trusted: true,
      messageSessionKey: OWN_CHAT,
    });
    expect(call("set", { contactId, trusted: false }).data).toMatchObject({ trusted: false });
    expect(readContactTrust(contactId)).toBeUndefined();
  });

  it("chooses the operator's chat with their main agent beforehand only when there is one", () => {
    const offered = () => call("get", { contactId }).data.suggestedSessionKey;
    const other = { sessionKey: "agent:helper:aa:newest", agentId: "helper", title: null, isPinned: true };
    const second = { sessionKey: "agent:main:aa:second", agentId: "main", title: null, isPinned: true };
    index.rows = [other, ...index.rows];
    expect(offered()).toBe(OWN_CHAT);
    index.rows = [...index.rows, second];
    expect(offered()).toBeUndefined();
    index.rows = [other];
    expect(offered()).toBeUndefined();
  });

  it("chooses none beforehand when the list was cut, since there may be more", () => {
    const helpers = Array.from({ length: 60 }, (_, n) => ({
      sessionKey: `agent:helper:aa:pinned-${n}`,
      agentId: "helper",
      isPinned: true,
    }));
    const own = { sessionKey: "agent:main:aa:first", agentId: "main", isPinned: true };
    index.rows = [own, ...helpers, ...index.rows];
    const { data } = call("get", { contactId });
    expect((data.chats as Array<{ agentId: string }>).filter((chat) => chat.agentId === "main")).toHaveLength(1);
    expect(data.suggestedSessionKey).toBeUndefined();
  });

  it("lists the operator's chats however many chats of other kinds are newer", () => {
    const others = Array.from({ length: 900 }, (_, n) => ({
      sessionKey: `agent:${["main:cron:job", "passthrough:openai:call", "main:sleep:night"][n % 3]}-${n}`,
      agentId: "main",
    }));
    index.rows = [...others, ...index.rows];
    expect(call("get", { contactId }).data.chats).toEqual([
      { sessionKey: OWN_CHAT, agentId: "main", title: "Planning" },
    ]);
  });

  it("keeps a pinned chat, and the one already chosen, however many of the operator's own chats are newer", () => {
    expect(call("set", { contactId, trusted: true, messageSessionKey: OWN_CHAT }).ok).toBe(true);
    const newer = Array.from({ length: 300 }, (_, n) => ({
      sessionKey: `agent:main:aa:newer-${n}`,
      agentId: "main",
      title: `Newer ${n}`,
    }));
    const pinned = { sessionKey: "agent:main:aa:pinned", agentId: "main", title: "Pinned", isPinned: true };
    index.rows = [...newer, ...index.rows, pinned];
    const { data } = call("get", { contactId });
    const listed = (data.chats as Array<{ sessionKey: string }>).map((chat) => chat.sessionKey);
    expect(listed[0]).toBe(pinned.sessionKey);
    expect(listed[1]).toBe("agent:main:aa:newer-0");
    expect(listed.at(-1)).toBe(OWN_CHAT);
    expect(new Set(listed).size).toBe(listed.length);
    expect(data.messageSessionKey).toBe(OWN_CHAT);
  });

  it("refuses a chat that is not the operator's own, and a missing one", () => {
    for (const messageSessionKey of [CONTACTS_CHAT, "", undefined]) {
      expect(call("set", { contactId, trusted: true, messageSessionKey })).toMatchObject({
        ok: false,
        data: { error: "invalid_chat" },
      });
    }
    expect(readContactTrust(contactId)).toBeUndefined();
  });

  it("says a card needs a verified direct chat first", () => {
    const bare = createContact({ displayName: "New Person", kind: "external" }).id;
    expect(call("get", { contactId: bare }).data).toMatchObject({ trusted: false, available: false });
    expect(call("set", { contactId: bare, trusted: true, messageSessionKey: OWN_CHAT })).toMatchObject({
      ok: false,
      data: { error: "no_verified_direct_chat" },
    });
  });

  it.each<[string, GatewayClient | null]>([
    ["a write-only device", client(GATEWAY_CLIENT_IDS.CONTROL_UI, ["operator.write"])],
    ["an agent's tool", client(GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, ["operator.admin"], AGENT_TOOL_CLIENT_DISPLAY_NAME)],
    ["the command line", client(GATEWAY_CLIENT_IDS.CLI, ["operator.admin", "operator.write"])],
    ["the runtime's own client", client(GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, ["operator.admin"])],
    ["no connection", null],
  ])("answers only the owner's own connection: not %s", (_name, caller) => {
    expect(call("get", { contactId }, caller)).toMatchObject({ ok: false, data: { error: "owner_only" } });
    expect(call("set", { contactId, trusted: true, messageSessionKey: OWN_CHAT }, caller)).toMatchObject({
      ok: false,
      data: { error: "owner_only" },
    });
    expect(readContactTrust(contactId)).toBeUndefined();
  });

  it("asks the admin scope", () => {
    for (const method of ["contacts.trust.get", "contacts.trust.set"]) {
      expect(authorizeOperatorScopesForMethod(method, ["operator.write"]).allowed, method).toBe(false);
      expect(authorizeOperatorScopesForMethod(method, ["operator.admin"]).allowed, method).toBe(true);
    }
  });
});
