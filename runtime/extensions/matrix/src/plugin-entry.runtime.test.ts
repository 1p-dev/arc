import type { GatewayRequestHandlerOptions } from "player-one/plugin-sdk/core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const verificationMocks = vi.hoisted(() => ({
  verifyMatrixRecoveryKey: vi.fn(async () => ({ success: true })),
  bootstrapMatrixVerification: vi.fn(async () => ({ success: true })),
  getMatrixVerificationStatus: vi.fn(async () => ({ verified: true })),
}));

vi.mock("./matrix/actions/verification.js", () => verificationMocks);

import {
  handleVerificationBootstrap,
  handleVerificationStatus,
  handleVerifyRecoveryKey,
} from "./plugin-entry.runtime.js";

function makeCtx(
  params: Record<string, unknown>,
  scopes?: string[],
): { ctx: GatewayRequestHandlerOptions; respond: ReturnType<typeof vi.fn> } {
  const respond = vi.fn();
  const ctx = {
    params,
    respond,
    client: scopes ? { connect: { scopes } } : null,
  } as unknown as GatewayRequestHandlerOptions;
  return { ctx, respond };
}

describe("matrix.verify.* gateway RPC scope checks (S1-5)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("refuses write-only and missing clients on every matrix.verify.* handler", async () => {
    const handlers: Array<[string, (ctx: GatewayRequestHandlerOptions) => Promise<void>, Record<string, unknown>]> = [
      ["matrix.verify.recoveryKey", handleVerifyRecoveryKey, { key: "recovery-key" }],
      ["matrix.verify.bootstrap", handleVerificationBootstrap, {}],
      ["matrix.verify.status", handleVerificationStatus, { includeRecoveryKey: true }],
    ];

    for (const [name, handler, params] of handlers) {
      for (const scopes of [["operator.read", "operator.write"], undefined]) {
        const { ctx, respond } = makeCtx(params, scopes);
        await handler(ctx);
        expect(respond, name).toHaveBeenCalledWith(false, { error: "missing scope: operator.admin" });
      }
    }

    expect(verificationMocks.verifyMatrixRecoveryKey).not.toHaveBeenCalled();
    expect(verificationMocks.bootstrapMatrixVerification).not.toHaveBeenCalled();
    expect(verificationMocks.getMatrixVerificationStatus).not.toHaveBeenCalled();
  });

  it("allows operator.admin on every matrix.verify.* handler", async () => {
    const recovery = makeCtx({ key: "recovery-key" }, ["operator.admin"]);
    await handleVerifyRecoveryKey(recovery.ctx);
    expect(verificationMocks.verifyMatrixRecoveryKey).toHaveBeenCalledOnce();
    expect(recovery.respond).toHaveBeenCalledWith(true, { success: true });

    const bootstrap = makeCtx({}, ["operator.admin"]);
    await handleVerificationBootstrap(bootstrap.ctx);
    expect(verificationMocks.bootstrapMatrixVerification).toHaveBeenCalledOnce();
    expect(bootstrap.respond).toHaveBeenCalledWith(true, { success: true });

    const status = makeCtx({ includeRecoveryKey: true }, ["operator.admin"]);
    await handleVerificationStatus(status.ctx);
    expect(verificationMocks.getMatrixVerificationStatus).toHaveBeenCalledOnce();
    expect(status.respond).toHaveBeenCalledWith(true, { verified: true });
  });
});
