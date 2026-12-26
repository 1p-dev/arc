import { describe, expect, it, vi } from "vitest";
import { connectionCarriesOwnerAuthority, resolveSessionOwnerAuthority } from "../agents/session-owner-authority.js";
import { getAppCredentialStore } from "../apps/app-credential.js";
import { isOperatorChatConnection } from "../ui-cards/index.js";
import { personDrivenConnection } from "./person-driven-connection.js";
import { handleGatewayRequest } from "./server-methods.js";
import { isAgentConfigWriter, isOperatorCaller } from "./server-methods/agent-config-writer.js";
import type { GatewayClient } from "./server-methods/types.js";

/**
 * The operator-only judgements every consent action already asks, each answering for an Arc app's own connection.
 * The app client here claims the Control UI's own id and the `ui` mode on purpose: the runtime writes `player-one-app`
 * and `app` over whatever a frame said, and these must hold on the server-side mark alone, whatever the client claims.
 */

const APP_MARK = {
  source: "arc" as const,
  name: "arc-live",
  scopeProjectId: "00000000-0000-0000-0000-000000000000",
  credential: `appcred_${"a".repeat(32)}`,
};

function client(opts: { app?: boolean; id?: string; mode?: string; scopes?: string[] } = {}): GatewayClient {
  return {
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      role: "operator",
      scopes: opts.scopes ?? ["operator.read", "operator.write", "operator.admin"],
      client: { id: opts.id ?? "player-one-control-ui", mode: opts.mode ?? "ui", version: "1", platform: "web" },
    },
    ...(opts.app ? { internal: { app: APP_MARK } } : {}),
  } as GatewayClient;
}

/** A request as a frame sends it, through the gate every frame takes, which refuses an app's parameters itself. */
async function call(method: string, params: Record<string, unknown>, who: GatewayClient) {
  let result: { ok: boolean; payload?: unknown; error?: { details?: unknown } } | undefined;
  await handleGatewayRequest({
    req: { type: "req", id: "1", method, params },
    client: who,
    isWebchatConnect: () => false,
    respond: (ok: boolean, payload?: unknown, error?: { details?: unknown }) => {
      result = { ok, payload, error };
    },
    context: { logGateway: { warn: vi.fn(), info: vi.fn() } } as never,
  });
  return result!;
}

/** An app's connection whose credential is live, as the gate requires of every call. */
function liveAppClient(): GatewayClient {
  const record = getAppCredentialStore().mint({ ref: { source: "arc", name: "arc-live" }, title: "Arc live" });
  return { ...client(), internal: { app: { ...APP_MARK, credential: record.credential } } }; // secret-scan-ok -- the wire field, not a value
}

describe("an Arc app's connection in the operator-only judgements", () => {
  it("is never the operator's own caller, though it claims the Control UI", () => {
    expect(isOperatorCaller(client())).toBe(true);
    expect(isOperatorCaller(client({ app: true }))).toBe(false);
  });

  it("writes config only as an agent may: exec approvals and signed requests refuse it", () => {
    expect(isAgentConfigWriter(client())).toBe(false);
    expect(isAgentConfigWriter(client({ app: true }))).toBe(true);
  });

  it("never answers a card, saves a card's values or takes a Vault capture ticket", () => {
    expect(isOperatorChatConnection(client())).toBe(true);
    expect(isOperatorChatConnection(client({ scopes: ["operator.read", "operator.write"] }))).toBe(false);
    expect(isOperatorChatConnection(client({ app: true }))).toBe(false);
  });

  it("is never a person's own page: no share, join, share answer, peer pairing or signed request", () => {
    expect(personDrivenConnection(client())).toBe(true);
    expect(personDrivenConnection(client({ app: true }))).toBe(false);
    expect(personDrivenConnection(client({ app: true, mode: "webchat" }))).toBe(false);
  });

  it("never sends the owner's message: not by its connection, not by the session's stamp, even holding admin", () => {
    const connection = { scopes: ["operator.admin", "operator.write"], fromApp: true };
    expect(connectionCarriesOwnerAuthority(connection)).toBe(false);
    expect(resolveSessionOwnerAuthority({ sessionOwnerAuthority: true, connection })).toEqual({
      isOwner: false,
      source: "none",
    });
    // The same turn from the person's own page is the owner's, by the stamp.
    expect(
      resolveSessionOwnerAuthority({ sessionOwnerAuthority: true, connection: { scopes: ["operator.write"] } }),
    ).toEqual({ isOwner: true, source: "session-stamp" });
  });

  it("cannot make a memory account automatic, confirm one, or start a copy to Fold: the person's own yes, which can bill", async () => {
    const app = liveAppClient();
    for (const [method, params] of [
      ["memory_accounts.set_place", { id: "acct-1", place: "automatic" }],
      ["memory_accounts.set_place", { id: "acct-1", place: "when-picked", confirm: true }],
      ["memory_accounts.set_place", { id: "acct-1", place: "automatic", confirm: true }],
      ["memory_accounts.copy_start", { space: "s", account: "a" }],
    ] as const) {
      // Refused by the app's parameter table (`operator_only`) or by the handler's operator-only check.
      expect(await call(method, { ...params }, app), `${method} ${JSON.stringify(params)}`).toMatchObject({
        ok: false,
      });
    }
  });
});
