import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { discoverConfigSecretTargetsByIds, resolveConfigSecretTargetByPath } from "./target-registry.js";

describe("secret target registry", () => {
  it("supports filtered discovery by target ids", () => {
    const targets = discoverConfigSecretTargetsByIds(
      {
        cron: {
          webhookToken: { source: "env", provider: "default", id: "TALK_API_KEY" },
        },
        gateway: {
          remote: {
            token: { source: "env", provider: "default", id: "REMOTE_TOKEN" },
          },
        },
      } as unknown as PlayerOneConfig,
      new Set(["cron.webhookToken"]),
    );

    expect(targets).toHaveLength(1);
    expect(targets[0]?.entry.id).toBe("cron.webhookToken");
    expect(targets[0]?.path).toBe("cron.webhookToken");
  });

  it("resolves config targets by exact path including sibling ref metadata", () => {
    const target = resolveConfigSecretTargetByPath(["channels", "googlechat", "serviceAccount"]);
    expect(target).not.toBeNull();
    expect(target?.entry.id).toBe("channels.googlechat.serviceAccount");
    expect(target?.refPathSegments).toEqual(["channels", "googlechat", "serviceAccountRef"]);
  });

  it("returns null when no config target path matches", () => {
    expect(resolveConfigSecretTargetByPath(["gateway", "auth", "mode"])).toBeNull();
  });

  it("registers the shared HTTP hook token for migration and resolution", () => {
    const target = resolveConfigSecretTargetByPath(["hooks", "token"]);
    expect(target?.entry).toMatchObject({
      id: "hooks.token",
      expectedResolvedValue: "string",
      includeInConfigure: true,
    });
  });
});
