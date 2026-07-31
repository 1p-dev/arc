import { describe, expect, it } from "vitest";
import {
  DEFAULT_BROWSER_OPERATION_TIMEOUT_MS,
  DEFAULT_BROWSER_TRANSPORT_TIMEOUT_MS,
  resolveBrowserTransportTimeoutMs,
} from "./timeouts.js";

describe("browser timeouts", () => {
  it("gives browser operations 60 seconds plus transport slack", () => {
    expect(DEFAULT_BROWSER_OPERATION_TIMEOUT_MS).toBe(60_000);
    expect(DEFAULT_BROWSER_TRANSPORT_TIMEOUT_MS).toBe(65_000);
    expect(resolveBrowserTransportTimeoutMs()).toBe(65_000);
  });

  it("does not let a shorter requested timeout make the transport expire first", () => {
    expect(resolveBrowserTransportTimeoutMs(30_000)).toBe(65_000);
  });

  it("extends the transport window beyond longer requested operations", () => {
    expect(resolveBrowserTransportTimeoutMs(120_000)).toBe(125_000);
  });
});
