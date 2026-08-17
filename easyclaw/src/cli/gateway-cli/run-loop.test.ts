import { describe, expect, it } from "vitest";
import { GatewayLockError } from "../../infra/gateway-lock.js";
import { shouldExitAfterFailedInProcessRestart } from "./run-loop.js";

describe("shouldExitAfterFailedInProcessRestart", () => {
  const portConflict = new GatewayLockError(
    "another gateway instance is already listening on ws://0.0.0.0:18789",
  );

  it("exits on a port conflict inside Kubernetes", () => {
    expect(
      shouldExitAfterFailedInProcessRestart(portConflict, {
        KUBERNETES_SERVICE_HOST: "10.0.0.1",
      }),
    ).toBe(true);
  });

  it("exits on a port conflict when supervision is declared explicitly", () => {
    expect(
      shouldExitAfterFailedInProcessRestart(portConflict, { OPENCLAW_SUPERVISED: "1" }),
    ).toBe(true);
  });

  it("recognises a lock error crossing bundle copies by name", () => {
    const foreign = new Error("another gateway instance is already listening");
    foreign.name = "GatewayLockError";
    expect(
      shouldExitAfterFailedInProcessRestart(foreign, { KUBERNETES_SERVICE_HOST: "10.0.0.1" }),
    ).toBe(true);
  });

  it("stays alive on a port conflict without a supervisor (macOS/dev policy)", () => {
    expect(shouldExitAfterFailedInProcessRestart(portConflict, {})).toBe(false);
  });

  it("stays alive for any other startup failure even under supervision", () => {
    expect(
      shouldExitAfterFailedInProcessRestart(new Error("config invalid"), {
        KUBERNETES_SERVICE_HOST: "10.0.0.1",
        OPENCLAW_SUPERVISED: "1",
      }),
    ).toBe(false);
  });
});
