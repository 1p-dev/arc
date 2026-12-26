import { appAnswerer } from "../../apps/permissions/index.js";
import type { OperatorAnswerPerson, OperatorAnswerSender } from "../../channels/operator/registry.js";
import { MCP_HARNESS_CHANNEL } from "../../sessions/remote-author.js";
import { resolveCallerIdentity } from "../api-key-caller.js";
import { connectionUser } from "../connection-user.js";
import { peekProcessPlayerOneAuthService } from "../player-one-auth-process.js";
import { resolveOwnAppMintingDeviceId } from "../workspace-sign-url.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

function stripRequestPerson(raw: unknown): OperatorAnswerSender | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  if (!("person" in record)) {
    return record as OperatorAnswerSender;
  }
  const { person: _ignored, ...rest } = record;
  return Object.keys(rest).length > 0 ? (rest as OperatorAnswerSender) : undefined;
}

function hasMultiplePersonAccounts(): boolean {
  const auth = peekProcessPlayerOneAuthService();
  if (!auth) {
    return false;
  }
  let count = 0;
  for (const user of auth.listUsers()) {
    if (user.role !== "software") {
      count += 1;
      if (count > 1) {
        return true;
      }
    }
  }
  return false;
}

function toAnswerPerson(
  user: { id: string; username: string; role: string } | null | undefined,
): OperatorAnswerPerson | undefined {
  if (!user || user.role === "software") {
    return undefined;
  }
  const id = user.id.trim();
  const name = user.username.trim();
  return id && name ? { id, name } : undefined;
}

/**
 * Who answered an `operator.respondToRequest` call, read from the connection:
 * - An Arc app keeps `via: "arc-app"` and its minted key/title, ignoring request `via`/`from`;
 *   for this installation's own apps on multi-user installs, `from.person` names the signed-in
 *   person on the device that opened the app.
 * - A coding harness on an API key keeps `via: "mcp"` and its own contact/name, ignoring request `via`/`from`.
 * - A signed-in person (`connectionUser(client)` with `role !== "software"`) ignores request
 *   `via`/`from`, records `via: "in-app"`, and sets `from.person` only when more than one person
 *   has an account on this install.
 * - Platform software (`role === "software"`) and connections without a signed-in person (shared
 *   token, CLI) record no `person`, and any request-supplied `from.person` is stripped.
 */
export function resolveRespondToRequestAnswerer(
  client: GatewayRequestHandlerOptions["client"],
  params: Record<string, unknown>,
): { via: string; from?: OperatorAnswerSender } {
  const answeredInApp = appAnswerer(client);
  if (answeredInApp) {
    const deviceId = resolveOwnAppMintingDeviceId(client);
    const auth = deviceId ? peekProcessPlayerOneAuthService() : null;
    const person = deviceId && auth ? toAnswerPerson(auth.getUserByDeviceId(deviceId)) : undefined;
    if (person && hasMultiplePersonAccounts()) {
      return {
        via: answeredInApp.via,
        from: { ...answeredInApp.from, person },
      };
    }
    return answeredInApp;
  }

  const identity = resolveCallerIdentity(client);
  if (identity.kind === "api-key") {
    return {
      via: MCP_HARNESS_CHANNEL,
      from: { senderId: identity.caller.contactId, displayName: identity.caller.displayName },
    };
  }

  const person = toAnswerPerson(connectionUser(client));
  if (person) {
    return {
      via: "in-app",
      ...(hasMultiplePersonAccounts() ? { from: { person } } : {}),
    };
  }

  const from = stripRequestPerson(params?.from);
  return {
    via: typeof params?.via === "string" && params.via ? params.via : "in-app",
    ...(from ? { from } : {}),
  };
}
