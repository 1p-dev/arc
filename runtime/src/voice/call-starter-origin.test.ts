/**
 * Who started a voice call, from the connection that started it (`call-starter-origin.ts`). A-1125-15: an app this
 * installation's operator opened is the operator, as their page is (Frank, 24 Nov 2026, 23:02-23:03), so its call is
 * the operator's. It was recorded as `api` before, whoever opened the app.
 */
import { describe, expect, it } from "vitest";
import { voiceCallStarterOrigin } from "./call-starter-origin.js";

/** An app connection's mark, with a made-up credential: nothing here checks it. */
const APP_MARK = {
  source: "arc",
  name: "voice-panel",
  scopeProjectId: "proj_test",
  credential: "appcred_test", // secret-scan-ok -- a test mark, not a value
} as const;

function connection(scopes: string[], app?: { mintedByOwner?: true }) {
  return { connect: { scopes }, ...(app ? { internal: { app: { ...APP_MARK, ...app } } } : {}) };
}

describe("who started a voice call", () => {
  it.each([
    ["the operator's own device, with the admin scope", connection(["operator.admin"])],
    ["an app the operator's device opened", connection(["operator.read", "operator.write"], { mintedByOwner: true })],
  ] as const)("is the operator for %s", (_label, client) => {
    expect(voiceCallStarterOrigin(client)).toBe("operator");
  });

  it.each([
    ["a device with only the write scope", connection(["operator.write"])],
    ["an app a device without owner authority opened", connection(["operator.read", "operator.write"], {})],
    ["an app whose connection somehow holds admin, opened by no owner", connection(["operator.admin"], {})],
    ["a connection with no scopes", connection([])],
  ] as const)("is api for %s", (_label, client) => {
    expect(voiceCallStarterOrigin(client)).toBe("api");
  });

  it("is api when there is no client", () => {
    expect(voiceCallStarterOrigin(undefined)).toBe("api");
    expect(voiceCallStarterOrigin(null)).toBe("api");
  });
});
