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

  it("grants Drive the media-upload path as well as the metadata path", () => {
    const spec = adapter.use?.({ capability: "drive", access: "readwrite", transport: "proxy" });
    const policy = normalizeVaultUsePolicy(
      spec?.policy as VaultHttpUsePolicy,
    ) as VaultHttpUsePolicy;
    expect(policy.pathPrefixes).toEqual(["/drive/v3/", "/upload/drive/v3/"]);
    // The broker matches prefixes positionally, so the upload path only passes
    // when its own prefix is present -- "/drive/v3/" sits mid-string there.
    const uploadPath = "/upload/drive/v3/files";
    expect(policy.pathPrefixes.some((prefix: string) => uploadPath.startsWith(prefix))).toBe(true);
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

  /**
   * #578. A customer's 41-60 MB Drive uploads returned 413 from the broker's
   * compatibility proxy, which buffered the whole body under a 16 MiB cap.
   * The broker streams now, so the cap is a policy choice; this pins it, and
   * pins that the gateway's own bound accepts it, so a future tightening on
   * EITHER side fails here instead of as a customer's 413.
   */
  it("grants Drive a request ceiling that fits a single-request video upload", () => {
    const spec = adapter.use?.({ capability: "drive", access: "readwrite", transport: "proxy" });
    const policy = spec?.policy as VaultHttpUsePolicy;
    expect(policy.maxRequestBytes).toBe(256 * 1024 * 1024);
    // The vault normalizer's own bound must admit it: the broker's contract
    // ceiling and the gateway's MAX_REQUEST_BYTES move in lockstep, and a
    // policy above either is refused at whichever side is lower.
    const normalized = normalizeVaultUsePolicy(policy);
    if (normalized.protocol !== "http") {
      throw new Error(`expected an HTTP policy, got ${normalized.protocol}`);
    }
    expect(normalized.maxRequestBytes).toBe(256 * 1024 * 1024);
  });

  it("refuses a request ceiling above the broker contract", () => {
    const spec = adapter.use?.({ capability: "drive", access: "readwrite", transport: "proxy" });
    const policy = { ...(spec?.policy as VaultHttpUsePolicy), maxRequestBytes: 256 * 1024 * 1024 + 1 };
    expect(() => normalizeVaultUsePolicy(policy)).toThrow(/request size/);
  });
});
