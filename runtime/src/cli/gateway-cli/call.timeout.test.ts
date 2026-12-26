import { describe, expect, it } from "vitest";
import { DEFAULT_GATEWAY_CALL_TIMEOUT_MS, resolveGatewayCliTimeoutMs } from "./call.js";

/** As the CLI hands it on when `--timeout` was not typed: Commander's default, marked as such. */
const NOT_TYPED = { timeout: String(DEFAULT_GATEWAY_CALL_TIMEOUT_MS), timeoutExplicit: false };

describe("how long `gateway call` waits", () => {
  it("gives usage.status time to read every account", () => {
    expect(resolveGatewayCliTimeoutMs("usage.status", NOT_TYPED)).toBe(60_000);
  });

  it("keeps a --timeout the caller typed, and the ordinary wait for other methods", () => {
    expect(resolveGatewayCliTimeoutMs("usage.status", { timeout: "5000", timeoutExplicit: true })).toBe(5_000);
    expect(resolveGatewayCliTimeoutMs("usage.cost", NOT_TYPED)).toBe(DEFAULT_GATEWAY_CALL_TIMEOUT_MS);
  });
});
