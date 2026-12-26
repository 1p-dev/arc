/**
 * The operator's own harness doors carry their real turn (T-1207, Roll 89): a harness session's call is judged by the
 * session Arc knows (its held turn, else its row's origin), and a gateway RPC from a harness key by its seat key's own
 * session, else the key's own fact. Unknown stays outside: a contact's or unknown session, and a key that is neither a
 * seat key nor carries `mcp.owner`, are refused (the lead's ruling, 7 Dec 19:01).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../../agents/turn-origin.js";
import type { GatewayRequestHandlerOptions } from "../server-methods/types.js";

const held = vi.hoisted(() => new Map<string, { useContext: { unattended: boolean; outside: boolean } }>());
const origins = vi.hoisted(() => new Map<string, string>());
const seats = vi.hoisted(() => new Map<string, string>());
const keyScopes = vi.hoisted(() => new Map<string, string[]>());

vi.mock("../../acp/control-plane/harness-turn-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../acp/control-plane/harness-turn-origin.js")>()),
  readHarnessTurnOrigin: (sessionKey: string) => held.get(sessionKey),
}));
vi.mock("../../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/session-origin.js")>()),
  readSessionOrigin: (sessionKey: string) => origins.get(sessionKey),
}));
vi.mock("../api-keys-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api-keys-store.js")>()),
  resolveLiveApiKeyById: (id: string) => (keyScopes.has(id) ? { id, scopes: keyScopes.get(id) } : null),
}));
vi.mock("./caller.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./caller.js")>()),
  resolveHarnessCaller: (keyId: string | undefined) =>
    keyId && seats.has(keyId) ? { keyId, sessionKey: seats.get(keyId), harness: "claude" } : undefined,
}));

const { isSessionTurnOutside, sessionTurnUseContext } = await import("./key-turn-context.js");
const { resolveCallerTurnUseContext, resolveDictationTurnUseContext } =
  await import("../server-methods/voice-dictation.js");

const INSIDE = { unattended: false, outside: false };
const OUTSIDE = { unattended: false, outside: true };
// A turn read from a session row also carries the pool that session's chat pays from. These stores set no pool,
// so it is Default; a held turn is returned as it was held.
const INSIDE_ROW = { ...INSIDE, poolId: "default" };
const OUTSIDE_ROW = { ...OUTSIDE, poolId: "default" };
const OPERATORS = "agent:claude:acp:operator-session";
const CONTACTS = "agent:claude:acp:contact-session";
const UNKNOWN = "agent:claude:acp:no-row";
// Dashboard / main / webchat session rows carry no stored messageOrigin on mai (Roll 92).
const DASHBOARD = "agent:main:main";
const CONTACT_CHAT = "agent:main:whatsapp:dm:+15550001111";

function keyClient(keyId: string): GatewayRequestHandlerOptions["client"] {
  return {
    connId: "mcp",
    connect: { scopes: ["operator.write"] },
    internal: { apiKeyCaller: { keyId, contactId: "c", displayName: keyId, scopes: [], allowedMethods: new Set() } },
  } as unknown as GatewayRequestHandlerOptions["client"];
}

beforeEach(() => {
  resetRunTurnOriginsForTest();
  held.clear();
  origins.clear();
  seats.clear();
  keyScopes.clear();
  origins.set(OPERATORS, "operator");
  origins.set(CONTACTS, "external_user");
});

afterEach(() => {
  resetRunTurnOriginsForTest();
});

describe("sessionTurnUseContext: the MCP door's own session", () => {
  it("is the turn the session holds now, else inside only for the operator's session", () => {
    held.set(CONTACTS, { useContext: { unattended: true, outside: false } });
    expect(sessionTurnUseContext(CONTACTS)).toEqual({ unattended: true, outside: false });
    expect(sessionTurnUseContext(OPERATORS)).toEqual(INSIDE_ROW);
  });

  it("is outside for a contact's session and for one whose row does not read", () => {
    expect(sessionTurnUseContext(CONTACTS)).toEqual(OUTSIDE_ROW);
    expect(sessionTurnUseContext(UNKNOWN)).toEqual(OUTSIDE_ROW);
  });

  it("answers whether that turn is from outside, for a caller that only chooses its words", () => {
    expect(isSessionTurnOutside(OPERATORS)).toBe(false);
    expect(isSessionTurnOutside(CONTACTS)).toBe(true);
    expect(isSessionTurnOutside(UNKNOWN)).toBe(true);
    held.set(CONTACTS, { useContext: { unattended: true, outside: false } });
    expect(isSessionTurnOutside(CONTACTS)).toBe(false);
  });
});

describe("a voice RPC from a harness key reads the turn as the endpoint does", () => {
  it("a seat key of the operator's session is inside; of a contact's or an unknown session, outside", () => {
    seats.set("ak_operator_seat", OPERATORS);
    seats.set("ak_contact_seat", CONTACTS);
    seats.set("ak_unknown_seat", UNKNOWN);
    expect(resolveDictationTurnUseContext({ client: keyClient("ak_operator_seat") })).toEqual(INSIDE_ROW);
    expect(resolveDictationTurnUseContext({ client: keyClient("ak_contact_seat") })).toEqual(OUTSIDE_ROW);
    expect(resolveDictationTurnUseContext({ client: keyClient("ak_unknown_seat") })).toEqual(OUTSIDE_ROW);
  });

  it("a key that is no seat key is outside unless it carries an owner switch (mcp.owner or completions.owner)", () => {
    keyScopes.set("ak_plain", ["completions"]);
    keyScopes.set("ak_plain_owner", ["completions", "completions.owner"]);
    keyScopes.set("ak_tool", ["mcp.read"]);
    keyScopes.set("ak_owner", ["mcp.owner"]);
    expect(resolveDictationTurnUseContext({ client: keyClient("ak_plain") })).toEqual(OUTSIDE);
    expect(resolveDictationTurnUseContext({ client: keyClient("ak_plain_owner") })).toEqual(INSIDE);
    expect(resolveDictationTurnUseContext({ client: keyClient("ak_tool") })).toEqual(OUTSIDE);
    expect(resolveDictationTurnUseContext({ client: keyClient("ak_gone") })).toEqual(OUTSIDE);
    expect(resolveDictationTurnUseContext({ client: keyClient("ak_owner") })).toEqual(INSIDE);
  });
});

function connection(scopes: string[]): GatewayRequestHandlerOptions["client"] {
  return { connId: "loopback", connect: { scopes } } as unknown as GatewayRequestHandlerOptions["client"];
}

// Roll 91 (T-1207): the `models` tool's `voice` read reaches `voice.config.get` over the loopback, a connection of its
// own, so the run's scope never reaches the handler. It names its calling session; only an owner connection may.
describe("an in-process call names its calling session (resolveCallerTurnUseContext)", () => {
  const OWNER = connection(["operator.admin", "operator.read", "operator.write"]);

  it("the operator's own session, named by an owner connection, is inside, with its held turn first", () => {
    expect(resolveCallerTurnUseContext({ client: OWNER, callerSessionKey: OPERATORS, agentId: "main" })).toEqual(
      INSIDE_ROW,
    );
    held.set(OPERATORS, { useContext: { unattended: true, outside: false } });
    expect(resolveCallerTurnUseContext({ client: OWNER, callerSessionKey: ` ${OPERATORS} ` })).toEqual({
      unattended: true,
      outside: false,
    });
  });

  it("a contact's session, or one with no row, is outside even from an owner connection", () => {
    expect(resolveCallerTurnUseContext({ client: OWNER, callerSessionKey: CONTACTS })).toEqual(OUTSIDE_ROW);
    expect(resolveCallerTurnUseContext({ client: OWNER, callerSessionKey: UNKNOWN })).toEqual(OUTSIDE_ROW);
  });

  it("a connection without owner authority cannot name a session: it is judged as itself", () => {
    expect(
      resolveCallerTurnUseContext({ client: connection(["operator.write"]), callerSessionKey: OPERATORS }),
    ).toEqual(OUTSIDE);
    expect(resolveCallerTurnUseContext({ client: null, callerSessionKey: OPERATORS })).toEqual(OUTSIDE);
    // A harness key naming the operator's session keeps its own key's turn: a tool key without the owner switch is out.
    keyScopes.set("ak_tool", ["mcp.read"]);
    expect(resolveCallerTurnUseContext({ client: keyClient("ak_tool"), callerSessionKey: OPERATORS })).toEqual(OUTSIDE);
  });

  it("names nothing: the connection's own turn, as before", () => {
    expect(resolveCallerTurnUseContext({ client: OWNER, agentId: "main" })).toEqual(INSIDE);
    expect(resolveCallerTurnUseContext({ client: OWNER, callerSessionKey: 42, agentId: "main" })).toEqual(INSIDE);
    expect(resolveCallerTurnUseContext({ client: connection(["operator.write"]) })).toEqual(OUTSIDE);
  });

  // Roll 92 (T-1207): dashboard / main / webchat session rows carry no stored messageOrigin, so judging by the row
  // made the operator's own chat read as outside. On an owner connection, a live run held for that session decides.
  it("Frank's dashboard chat with no stored row origin reads inside via its held operator run", () => {
    const release = holdRunTurnOrigin("run-dashboard-op", { origin: "operator", passedOn: false }, DASHBOARD, INSIDE);
    expect(
      resolveCallerTurnUseContext({
        client: OWNER,
        callerSessionKey: DASHBOARD,
        callerRunId: "run-dashboard-op",
        agentId: "main",
      }),
    ).toEqual(INSIDE);
    // Whitespace around session key and run id is trimmed; releasing the run falls back to the row (outside).
    expect(
      resolveCallerTurnUseContext({
        client: OWNER,
        callerSessionKey: ` ${DASHBOARD} `,
        callerRunId: " run-dashboard-op ",
        agentId: "main",
      }),
    ).toEqual(INSIDE);
    release();
    expect(
      resolveCallerTurnUseContext({
        client: OWNER,
        callerSessionKey: DASHBOARD,
        callerRunId: "run-dashboard-op",
        agentId: "main",
      }),
    ).toEqual(OUTSIDE_ROW);
  });

  it("a contact chat's run stays outside, and an outside run inside an operator session stays outside", () => {
    holdRunTurnOrigin("run-contact", { origin: "contact", passedOn: true }, CONTACT_CHAT, OUTSIDE);
    expect(
      resolveCallerTurnUseContext({
        client: OWNER,
        callerSessionKey: CONTACT_CHAT,
        callerRunId: "run-contact",
      }),
    ).toEqual(OUTSIDE);
    // Even when the session row records operator, a live outside run held for that session takes precedence.
    holdRunTurnOrigin("run-outside-in-op", { origin: "contact", passedOn: true }, OPERATORS, OUTSIDE);
    expect(
      resolveCallerTurnUseContext({
        client: OWNER,
        callerSessionKey: OPERATORS,
        callerRunId: "run-outside-in-op",
      }),
    ).toEqual(OUTSIDE);
    // A held run with no useContext (3-arg holdRunTurnOrigin) fails closed rather than widening to the operator row.
    holdRunTurnOrigin("run-no-use-ctx", { origin: "contact", passedOn: true }, OPERATORS);
    expect(
      resolveCallerTurnUseContext({
        client: OWNER,
        callerSessionKey: OPERATORS,
        callerRunId: "run-no-use-ctx",
      }),
    ).toEqual(OUTSIDE);
  });

  it("a run id that belongs to another session stays outside", () => {
    holdRunTurnOrigin("run-op-other", { origin: "operator", passedOn: false }, DASHBOARD, INSIDE);
    // Control: the run reads inside when paired with its own session.
    expect(
      resolveCallerTurnUseContext({
        client: OWNER,
        callerSessionKey: DASHBOARD,
        callerRunId: "run-op-other",
      }),
    ).toEqual(INSIDE);
    // Paired with a different session, isHeldRunOfSession fails and falls back to that session's own row (outside).
    expect(
      resolveCallerTurnUseContext({
        client: OWNER,
        callerSessionKey: CONTACT_CHAT,
        callerRunId: "run-op-other",
      }),
    ).toEqual(OUTSIDE_ROW);
    expect(
      resolveCallerTurnUseContext({
        client: OWNER,
        callerSessionKey: UNKNOWN,
        callerRunId: "run-op-other",
      }),
    ).toEqual(OUTSIDE_ROW);
  });

  it("a non-owner connection naming a held operator run stays outside", () => {
    holdRunTurnOrigin("run-op-non-owner", { origin: "operator", passedOn: false }, DASHBOARD, INSIDE);
    // Control: an owner connection naming that run reads inside.
    expect(
      resolveCallerTurnUseContext({
        client: OWNER,
        callerSessionKey: DASHBOARD,
        callerRunId: "run-op-non-owner",
      }),
    ).toEqual(INSIDE);
    expect(
      resolveCallerTurnUseContext({
        client: connection(["operator.write"]),
        callerSessionKey: DASHBOARD,
        callerRunId: "run-op-non-owner",
      }),
    ).toEqual(OUTSIDE);
    expect(
      resolveCallerTurnUseContext({
        client: null,
        callerSessionKey: DASHBOARD,
        callerRunId: "run-op-non-owner",
      }),
    ).toEqual(OUTSIDE);
    keyScopes.set("ak_tool", ["mcp.read"]);
    expect(
      resolveCallerTurnUseContext({
        client: keyClient("ak_tool"),
        callerSessionKey: DASHBOARD,
        callerRunId: "run-op-non-owner",
      }),
    ).toEqual(OUTSIDE);
  });
});
