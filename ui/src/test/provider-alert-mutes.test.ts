/** @vitest-environment jsdom */

import { beforeEach, describe, expect, it } from "vitest";
import {
  buildHeaderChips,
  legacyHeaderChipMuteKeys,
} from "@/components/shell/provider-status/header-chips";
import type { ProviderAccountsMap } from "@/gateway/providerAccounts";
import {
  PROVIDER_ALERT_MUTE_FOREVER,
  loadProviderAlertMutes,
  migrateProviderAlertMuteKeys,
  reconcileProviderAlertMutes,
  saveProviderAlertMutes,
  withProviderAlertMuteForever,
} from "@/lib/provider-alert-mutes";

describe("provider alert mute storage", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("persists a provider's acknowledged state across reloads", () => {
    saveProviderAlertMutes({
      "anthropic:default": "usage:red",
      "openai-codex:work": "error:Signed out",
    });

    expect(loadProviderAlertMutes()).toEqual({
      "anthropic:default": "usage:red",
      "openai-codex:work": "error:Signed out",
    });
  });

  it("removes the stored record when no mutes remain", () => {
    saveProviderAlertMutes({ "anthropic:default": "usage:red" });
    saveProviderAlertMutes({});

    expect(loadProviderAlertMutes()).toEqual({});
  });

  it("persists a permanent mute across reloads", () => {
    const mutes = withProviderAlertMuteForever({}, "anthropic:default");
    saveProviderAlertMutes(mutes);

    expect(loadProviderAlertMutes()).toEqual(mutes);
  });

  it("carries saved raw-id mutes over when a family-keyed header tile gains a display name", () => {
    const accounts: ProviderAccountsMap = {
      byProvider: {},
      byProfile: {
        "anthropic:default": {
          provider: "anthropic",
          profileId: "anthropic:default",
          profileSource: "oauth",
          email: "claude@example.com",
          fetchedAt: 0,
        },
      },
      profiles: {
        "opencode-go:default": {
          id: "opencode-go:default",
          provider: "opencode-go",
          type: "api_key",
        },
      },
      providerIds: ["anthropic", "anthropic-vertex", "opencode-go"],
      headerChipModes: {
        anthropic: "usage",
        "anthropic-vertex": "token-count",
        "opencode-go": "usage",
      },
    };
    const chips = buildHeaderChips({
      accounts,
      providers: [
        {
          provider: "opencode-go",
          displayName: "",
          profileId: "opencode-go:default",
          status: "error",
          error: "Account unavailable",
          windows: [],
        },
      ],
    });

    const aliases = legacyHeaderChipMuteKeys(chips);
    expect(aliases).toEqual({
      "anthropic-vertex": "Claude on Vertex AI",
      "opencode-go": "OpenCode Go",
    });

    const migrated = migrateProviderAlertMuteKeys(
      {
        "anthropic-vertex": PROVIDER_ALERT_MUTE_FOREVER,
        "opencode-go": "error:Account unavailable",
      },
      aliases,
    );
    expect(migrated).toEqual({
      "Claude on Vertex AI": PROVIDER_ALERT_MUTE_FOREVER,
      "OpenCode Go": "error:Account unavailable",
    });
    expect(
      reconcileProviderAlertMutes(
        migrated,
        {
          "anthropic:default": null,
          "Claude on Vertex AI": null,
          "OpenCode Go": "error:Account unavailable",
        },
        true,
      ),
    ).toEqual(migrated);
  });

  it("keeps an existing display-name mute and returns the same reference when no alias matches", () => {
    const current = {
      "opencode-go": "error:old",
      "OpenCode Go": PROVIDER_ALERT_MUTE_FOREVER,
    };
    expect(migrateProviderAlertMuteKeys(current, { "opencode-go": "OpenCode Go" })).toEqual({
      "OpenCode Go": PROVIDER_ALERT_MUTE_FOREVER,
    });

    const unchanged = { "OpenCode Go": PROVIDER_ALERT_MUTE_FOREVER };
    expect(migrateProviderAlertMuteKeys(unchanged, { "opencode-go": "OpenCode Go" })).toBe(unchanged);
  });
});
