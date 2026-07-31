import { describe, expect, it } from "vitest";
import type { VaultHttpUsePolicy } from "../vault/types.js";
import { normalizeVaultUsePolicy } from "../vault/use-policy.js";
import { GOOGLE_WORKSPACE_DISCOVERY_TARGETS } from "./google-workspace-api-targets.js";
import { createGoogleWorkspaceConnectionAdapter } from "./google-workspace.js";

const adapter = createGoogleWorkspaceConnectionAdapter({
  deliver: async () => {
    throw new Error("delivery is not exercised by use-policy tests");
  },
});

describe("google workspace use policy", () => {
  it("adds the public discovery lane for proxy transport", () => {
    const spec = adapter.use?.({ capability: "gmail", access: "readonly", transport: "proxy" });
    const policy = spec?.policy as VaultHttpUsePolicy;
    expect(policy.host).toBe("gmail.googleapis.com");
    expect(policy.publicTargets).toEqual(GOOGLE_WORKSPACE_DISCOVERY_TARGETS);
    expect(
      policy.publicTargets?.every((target) =>
        target.methods.every((method) => method === "GET" || method === "HEAD"),
      ),
    ).toBe(true);
  });

  it("keeps structured transport free of public targets for older brokers", () => {
    const spec = adapter.use?.({ capability: "calendar", transport: "structured" });
    expect(spec?.policy).not.toHaveProperty("publicTargets");
  });

  it("produces a policy the vault normalizer accepts unchanged", () => {
    const spec = adapter.use?.({ capability: "calendar", access: "readwrite", transport: "proxy" });
    const normalized = normalizeVaultUsePolicy(spec?.policy as VaultHttpUsePolicy);
    expect(normalized).toMatchObject({
      host: "www.googleapis.com",
      pathPrefixes: ["/calendar/v3/"],
      publicTargets: GOOGLE_WORKSPACE_DISCOVERY_TARGETS,
    });
  });
});
