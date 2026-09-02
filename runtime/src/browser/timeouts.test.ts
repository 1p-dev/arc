import { describe, expect, it } from "vitest";
import {
  DEFAULT_BROWSER_ACTION_TIMEOUT_MS,
  DEFAULT_BROWSER_OPERATION_TIMEOUT_MS,
  DEFAULT_BROWSER_TRANSPORT_TIMEOUT_MS,
  resolveBrowserActionTimeoutMs,
  resolveBrowserActionTransportTimeoutMs,
  resolveBrowserTransportTimeoutMs,
} from "./timeouts.js";

describe("browser timeouts", () => {
  it("keeps ordinary actions responsive and long operations tolerant", () => {
    expect(DEFAULT_BROWSER_ACTION_TIMEOUT_MS).toBe(8_000);
    expect(DEFAULT_BROWSER_OPERATION_TIMEOUT_MS).toBe(60_000);
    expect(DEFAULT_BROWSER_TRANSPORT_TIMEOUT_MS).toBe(65_000);
    expect(resolveBrowserTransportTimeoutMs()).toBe(65_000);
    expect(resolveBrowserActionTimeoutMs({ kind: "click" })).toBe(8_000);
    expect(resolveBrowserActionTransportTimeoutMs({ kind: "click" })).toBe(13_000);
    expect(resolveBrowserActionTimeoutMs({ kind: "wait" })).toBe(60_000);
    expect(resolveBrowserActionTransportTimeoutMs({ kind: "wait" })).toBe(65_000);
  });

  it("keeps transport slack beyond an explicit action timeout", () => {
    expect(resolveBrowserTransportTimeoutMs(30_000)).toBe(35_000);
    expect(resolveBrowserActionTransportTimeoutMs({ kind: "click", timeoutMs: 30_000 })).toBe(
      35_000,
    );
  });

  it("extends the transport window beyond longer requested operations", () => {
    expect(resolveBrowserTransportTimeoutMs(120_000)).toBe(125_000);
  });
});
