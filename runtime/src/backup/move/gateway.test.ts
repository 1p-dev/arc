/**
 * The move's RPCs as the gateway gets them: registered by the backup domain's
 * own `registerBackupGatewayMethods`, classified in the method scopes, and
 * answering. `backup.move.availability` is the one the Backup tab asks first,
 * before anything is prepared.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ADMIN_SCOPE,
  READ_SCOPE,
  isGatewayMethodClassified,
  resolveRequiredOperatorScopeForMethod,
} from "../../gateway/method-scopes.js";
import { LIMITS } from "../../instance-transfer/index.js";
import { registerBackupGatewayMethods } from "../gateway.js";
import { resetBackupMoveForTests } from "./consumer.js";

const MOVE_METHODS = {
  "backup.move.availability": READ_SCOPE,
  "backup.move.status": READ_SCOPE,
  "backup.pull.status": READ_SCOPE,
  "backup.move.issue": ADMIN_SCOPE,
  "backup.move.revoke": ADMIN_SCOPE,
  "backup.pull.start": ADMIN_SCOPE,
  "backup.pull.confirm": ADMIN_SCOPE,
} as const;

type Handler = (ctx: {
  params?: Record<string, unknown>;
  respond: ReturnType<typeof vi.fn>;
  client?: unknown;
}) => void | Promise<void>;

function registered(): Map<string, Handler> {
  const handlers = new Map<string, Handler>();
  registerBackupGatewayMethods(
    { registerGatewayMethod: (name, handler) => handlers.set(name, handler as unknown as Handler) },
    { platformVersion: "test" },
  );
  return handlers;
}

afterEach(() => {
  resetBackupMoveForTests();
});

describe("the move's gateway methods", () => {
  it("are every one registered by the backup domain, each in the scope the contract gives it", () => {
    const handlers = registered();
    for (const [method, scope] of Object.entries(MOVE_METHODS)) {
      expect(handlers.has(method), method).toBe(true);
      expect(isGatewayMethodClassified(method), method).toBe(true);
      expect(resolveRequiredOperatorScopeForMethod(method), method).toBe(scope);
    }
  });

  it("answer backup.move.availability before anything is prepared", async () => {
    const respond = vi.fn();
    await registered().get("backup.move.availability")!({ params: {}, respond });
    // No shared transfer component in this process, so no public address to serve from.
    expect(respond).toHaveBeenCalledWith(true, {
      available: false,
      refusal: "no_public_address",
      maxPartBytes: LIMITS.fileBytes,
    });
  });
});
