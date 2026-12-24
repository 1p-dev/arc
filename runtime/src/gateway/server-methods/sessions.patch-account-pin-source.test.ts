/**
 * `sessions.patch` labels a spawned helper's inherited account as the spawn's only when the runtime's own connection
 * says so (`config/sessions/account-pin-source.ts`): the spawn patches its child on that connection. Any other caller
 * stating it is refused before the store is touched, so no client relabels a person's pick.
 */

import { describe, expect, it, vi } from "vitest";
import { ACCOUNT_PIN_SOURCE_NOT_STATED } from "../../config/sessions/account-pin-source.js";
import { sessionsHandlers } from "./sessions.js";
import type { GatewayRequestContext, RespondFn } from "./types.js";

vi.mock("../../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/config.js")>();
  return { ...actual, loadConfig: () => ({ agents: { list: [{ id: "main", default: true }] } }) };
});

const HELPER = "agent:main:subagent:helper-1";
const LABELED = { key: HELPER, model: "anthropic/claude-sonnet-4-6@anthropic:d1", accountPinSource: "spawn" };

async function patchAs(client: unknown) {
  const respond = vi.fn();
  await sessionsHandlers["sessions.patch"]({
    req: { id: "account-pin-source" } as never,
    params: LABELED,
    respond: respond as unknown as RespondFn,
    context: {} as GatewayRequestContext,
    client: client as never,
    isWebchatConnect: () => false,
  });
  return respond;
}

describe("sessions.patch and the spawn's account label", () => {
  it.each([
    ["no connection", null],
    ["an operator connection that is not the runtime's", { connect: { scopes: ["operator.admin"] } }],
    ["a backend connection without the runtime's grants", { connect: { scopes: ["operator.admin"] }, internal: {} }],
    [
      "a plugin run allowed to name a model",
      { connect: { scopes: ["operator.admin"] }, internal: { allowModelOverride: true } },
    ],
  ])("refuses one stated by %s", async (_name, client) => {
    const respond = await patchAs(client);
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: ACCOUNT_PIN_SOURCE_NOT_STATED }),
    );
  });

  it("lets the runtime's own connection (the spawn's) state it past the gate", async () => {
    const respond = await patchAs({ connect: { scopes: ["operator.admin"] }, internal: { allowMessageOrigin: true } });
    expect(respond).toHaveBeenCalled();
    expect(respond).not.toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: ACCOUNT_PIN_SOURCE_NOT_STATED }),
    );
  });
});
