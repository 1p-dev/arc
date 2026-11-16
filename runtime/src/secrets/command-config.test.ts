import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { collectCommandSecretAssignmentsFromSnapshot } from "./command-config.js";

describe("collectCommandSecretAssignmentsFromSnapshot", () => {
  it("returns assignments from the active runtime snapshot for configured refs", () => {
    const sourceConfig = {
      cron: {
        webhookToken: { source: "env", provider: "default", id: "TALK_API_KEY" },
      },
    } as unknown as PlayerOneConfig;
    const resolvedConfig = {
      cron: {
        webhookToken: "talk-key", // pragma: allowlist secret
      },
    } as unknown as PlayerOneConfig;

    const result = collectCommandSecretAssignmentsFromSnapshot({
      sourceConfig,
      resolvedConfig,
      commandName: "memory status",
      targetIds: new Set(["cron.webhookToken"]),
    });

    expect(result.assignments).toEqual([
      {
        path: "cron.webhookToken",
        pathSegments: ["cron", "webhookToken"],
        value: "talk-key",
      },
    ]);
  });

  it("throws when configured refs are unresolved in the snapshot", () => {
    const sourceConfig = {
      cron: {
        webhookToken: { source: "env", provider: "default", id: "TALK_API_KEY" },
      },
    } as unknown as PlayerOneConfig;
    const resolvedConfig = {
      cron: {},
    } as unknown as PlayerOneConfig;

    expect(() =>
      collectCommandSecretAssignmentsFromSnapshot({
        sourceConfig,
        resolvedConfig,
        commandName: "memory search",
        targetIds: new Set(["cron.webhookToken"]),
      }),
    ).toThrow(/memory search: cron\.webhookToken is unresolved in the active runtime snapshot/);
  });

  it("skips unresolved refs that are marked inactive by runtime warnings", () => {
    const sourceConfig = {
      cron: { webhookToken: { source: "env", provider: "default", id: "INACTIVE_TALK_KEY" } },
    } as unknown as PlayerOneConfig;
    const resolvedConfig = {
      cron: { webhookToken: { source: "env", provider: "default", id: "INACTIVE_TALK_KEY" } },
    } as unknown as PlayerOneConfig;

    const result = collectCommandSecretAssignmentsFromSnapshot({
      sourceConfig,
      resolvedConfig,
      commandName: "talk",
      targetIds: new Set(["cron.webhookToken"]),
      inactiveRefPaths: new Set(["cron.webhookToken"]),
    });

    expect(result.assignments).toEqual([]);
    expect(result.diagnostics).toEqual([
      "cron.webhookToken: secret ref is configured on an inactive surface; skipping command-time assignment.",
    ]);
  });
});
