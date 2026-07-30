import { describe, expect, it, vi } from "vitest";
import type { ChannelPlugin } from "../../channels/plugins/types.js";
import { checkChannelIngress } from "./channels.js";

type TestAccount = {
  enabled: boolean;
  configured: boolean;
};

function pluginFor(
  params: {
    account?: TestAccount;
    decision?: "allow" | "deny" | "unknown";
    withAdmission?: boolean;
  } = {},
): ChannelPlugin<TestAccount> {
  const account = params.account ?? { enabled: true, configured: true };
  return {
    id: "test-channel",
    meta: {
      id: "test-channel",
      label: "Test",
      selectionLabel: "Test",
      docsPath: "/channels/test",
      blurb: "Test channel",
    },
    capabilities: { chatTypes: ["direct"] },
    config: {
      listAccountIds: () => ["primary"],
      resolveAccount: () => account,
      isEnabled: (resolved) => resolved.enabled,
      isConfigured: (resolved) => resolved.configured,
    },
    security:
      params.withAdmission === false
        ? undefined
        : {
            assessInbound: vi.fn(() => ({
              decision: params.decision ?? "allow",
              checks: [
                {
                  code: "test_admission",
                  status: params.decision === "deny" ? ("block" as const) : ("pass" as const),
                  message: "Synthetic admission result.",
                },
              ],
            })),
          },
  };
}

describe("checkChannelIngress", () => {
  it("delegates admission to the channel adapter", async () => {
    const plugin = pluginFor();
    const result = await checkChannelIngress({
      plugin,
      cfg: {},
      accountId: "primary",
      expectation: { senderIds: ["sender-1"] },
    });

    expect(result.decision).toBe("allow");
    expect(result.checks[0]?.code).toBe("test_admission");
    expect(plugin.security?.assessInbound).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: "primary" }),
      { senderIds: ["sender-1"] },
    );
  });

  it("blocks a missing, disabled or unconfigured account before admission", async () => {
    const missing = await checkChannelIngress({
      plugin: pluginFor(),
      cfg: {},
      accountId: "missing",
      expectation: { senderIds: ["sender-1"] },
    });
    const disabled = await checkChannelIngress({
      plugin: pluginFor({ account: { enabled: false, configured: true } }),
      cfg: {},
      accountId: "primary",
      expectation: { senderIds: ["sender-1"] },
    });
    const unconfigured = await checkChannelIngress({
      plugin: pluginFor({ account: { enabled: true, configured: false } }),
      cfg: {},
      accountId: "primary",
      expectation: { senderIds: ["sender-1"] },
    });

    expect(missing.checks[0]?.code).toBe("channel_account_missing");
    expect(disabled.checks[0]?.code).toBe("channel_account_disabled");
    expect(unconfigured.checks[0]?.code).toBe("channel_account_unconfigured");
    expect([missing.decision, disabled.decision, unconfigured.decision]).toEqual([
      "deny",
      "deny",
      "deny",
    ]);
  });

  it("returns unknown when the adapter has no admission contract", async () => {
    const result = await checkChannelIngress({
      plugin: pluginFor({ withAdmission: false }),
      cfg: {},
      accountId: "primary",
      expectation: { senderIds: ["sender-1"] },
    });

    expect(result).toMatchObject({
      decision: "unknown",
      checks: [{ code: "channel_admission_unsupported", status: "unknown" }],
    });
  });
});
