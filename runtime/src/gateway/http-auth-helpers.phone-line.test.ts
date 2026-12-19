import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { createApiKey } from "./api-keys-store.js";
import type { ResolvedGatewayAuth } from "./auth.js";
import { authorizeGatewayRouteBearerRequestOrReply } from "./http-auth-helpers.js";
import { LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS } from "./local-runtime-capability.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "phone-line-auth-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

const auth: ResolvedGatewayAuth = { mode: "token", token: "gateway-secret" } as ResolvedGatewayAuth;

function fakeRequest(bearer: string): IncomingMessage {
  return {
    headers: { authorization: `Bearer ${bearer}` },
    socket: { remoteAddress: "203.0.113.5" },
    url: "/v1/chat/completions",
    method: "POST",
  } as unknown as IncomingMessage;
}

function fakeResponse(): ServerResponse & { statusCode: number; ended: boolean } {
  const res = {
    statusCode: 200,
    ended: false,
    headersSent: false,
    setHeader() {},
    writeHead(status: number) {
      res.statusCode = status;
      return res;
    },
    end() {
      res.ended = true;
    },
  };
  return res as unknown as ServerResponse & { statusCode: number; ended: boolean };
}

async function authorize(bearer: string, acceptPhoneLineKey: boolean) {
  const res = fakeResponse();
  const result = await authorizeGatewayRouteBearerRequestOrReply({
    req: fakeRequest(bearer),
    res,
    auth,
    localRuntimeOperation: LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS.V1_CHAT_COMPLETIONS,
    acceptPhoneLineKey,
  });
  return { result, res };
}

describe("phone-line keys on gateway routes", () => {
  it("admits a phone-line key only where the route opts in, and never any other scoped key", async () => {
    const line = createApiKey({ name: "line", scopes: ["phone-line"] });
    const completions = createApiKey({ name: "app", scopes: ["completions"] });

    const admitted = await authorize(line.token, true);
    expect(admitted.result).toEqual({ kind: "phone-line-key", key: expect.objectContaining({ id: line.record.id }) });
    expect(admitted.res.ended).toBe(false);

    const refusedElsewhere = await authorize(line.token, false);
    expect(refusedElsewhere.result).toBeUndefined();
    expect(refusedElsewhere.res.statusCode).toBe(401);

    const otherScope = await authorize(completions.token, true);
    expect(otherScope.result).toBeUndefined();
    expect(otherScope.res.statusCode).toBe(401);

    const bogus = await authorize("ek_not-a-real-key", true);
    expect(bogus.result).toBeUndefined();
    expect(bogus.res.statusCode).toBe(401);

    const gateway = await authorize("gateway-secret", true);
    expect(gateway.result).toEqual({ kind: "gateway", method: "token" });
  });
});
