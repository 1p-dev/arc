import { describe, expect, it } from "vitest";
import { resolveGatewayWsCompressionMode, resolveGatewayWsPerMessageDeflate } from "./ws-compression.js";

describe("resolveGatewayWsCompressionMode", () => {
  it("defaults to bounded deflate when unset or blank", () => {
    expect(resolveGatewayWsCompressionMode(undefined)).toBe("deflate");
    expect(resolveGatewayWsCompressionMode("")).toBe("deflate");
    expect(resolveGatewayWsCompressionMode("   ")).toBe("deflate");
  });

  it("treats truthy values and unknown strings as bounded deflate", () => {
    for (const v of ["on", "1", "true", "yes", "deflate", "DEFLATE", "wat"]) {
      expect(resolveGatewayWsCompressionMode(v)).toBe("deflate");
    }
  });

  it("recognises the max-ratio aliases", () => {
    expect(resolveGatewayWsCompressionMode("max")).toBe("deflate-max");
    expect(resolveGatewayWsCompressionMode("deflate-max")).toBe("deflate-max");
    expect(resolveGatewayWsCompressionMode(" Max ")).toBe("deflate-max");
  });

  it("disables on falsy values and none", () => {
    for (const v of ["off", "0", "false", "no", "none", "OFF"]) {
      expect(resolveGatewayWsCompressionMode(v)).toBe("off");
    }
  });
});

describe("resolveGatewayWsPerMessageDeflate", () => {
  it("returns false when disabled", () => {
    expect(resolveGatewayWsPerMessageDeflate({ PLAYER_ONE_GATEWAY_WS_COMPRESSION: "off" })).toBe(false);
  });

  it("bounds memory by default (no context takeover, capped concurrency)", () => {
    const opts = resolveGatewayWsPerMessageDeflate({});
    expect(opts).not.toBe(false);
    if (opts === false) {
      return;
    }
    expect(opts.serverNoContextTakeover).toBe(true);
    expect(opts.clientNoContextTakeover).toBe(true);
    expect(opts.concurrencyLimit).toBe(10);
    expect(opts.threshold).toBe(1024);
  });

  it("leaves context takeover on for max mode with a lower default threshold", () => {
    const opts = resolveGatewayWsPerMessageDeflate({
      PLAYER_ONE_GATEWAY_WS_COMPRESSION: "max",
    });
    expect(opts).not.toBe(false);
    if (opts === false) {
      return;
    }
    expect(opts.serverNoContextTakeover).toBeUndefined();
    expect(opts.clientNoContextTakeover).toBeUndefined();
    expect(opts.concurrencyLimit).toBe(10);
    expect(opts.threshold).toBe(256);
  });

  it("honours a valid threshold override and ignores invalid ones", () => {
    expect(
      resolveGatewayWsPerMessageDeflate({
        PLAYER_ONE_GATEWAY_WS_COMPRESSION: "deflate",
        PLAYER_ONE_GATEWAY_WS_COMPRESSION_THRESHOLD: "4096",
      }),
    ).toMatchObject({ threshold: 4096 });

    expect(
      resolveGatewayWsPerMessageDeflate({
        PLAYER_ONE_GATEWAY_WS_COMPRESSION: "deflate",
        PLAYER_ONE_GATEWAY_WS_COMPRESSION_THRESHOLD: "not-a-number",
      }),
    ).toMatchObject({ threshold: 1024 });
  });
});
