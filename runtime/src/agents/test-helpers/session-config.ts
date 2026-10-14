import type { PlayerOneConfig } from "../../config/config.js";

export function createPerSenderSessionConfig(
  overrides: Partial<NonNullable<PlayerOneConfig["session"]>> = {},
): NonNullable<PlayerOneConfig["session"]> {
  return {
    mainKey: "main",
    scope: "per-sender",
    ...overrides,
  };
}
