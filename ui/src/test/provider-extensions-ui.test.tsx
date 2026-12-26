/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  providerDefs,
  quickAddProvidersFromAvailable,
  setupIdForProvider,
} from "@/components/setup/provider-defs";
import { parseConnectableProviders } from "@/lib/providerConnectCards";
import { configEntryRunsWithoutKey, keylessProviderIdsFromAvailable } from "@/lib/keyless-config-provider";
import {
  buildHeaderChips,
  headerChipSuppliesUsage,
} from "@/components/shell/provider-status/header-chips";
import { headerChipTileState, tileValueText } from "@/components/shell/provider-status/tile-state";
import type { ProviderAccountsMap, ProviderUsageSnapshot } from "@/gateway/jobsApi";
import { AccountStatusBadge } from "@/components/provider-detail/account-status-badge";
import { AccountActionBar } from "@/components/provider-detail/AccountActionBar";
import { availabilityPresentation, modelAvailabilityPresentation } from "@/lib/modelAvailability";
import { standingOf } from "@/pages/admin/harnesses/model";
import { providerDisplayName } from "@/lib/provider-display";
import { PROVIDER_LOGOS } from "@/lib/providerLogos";
import { accountServiceLogoId } from "@/lib/accountPoolDisplay";

afterEach(() => {
  cleanup();
});

describe("Slice 6B — data-driven Add Account, connectCards & Quick Add", () => {
  it("emits zero cards when providers.available is empty (no 15-card static fallback)", () => {
    expect(providerDefs([])).toEqual([]);
    expect(quickAddProvidersFromAvailable([])).toEqual([]);
  });

  it("hides uninstalled providers and hides OAuth card when shared-ID attachment is absent", () => {
    const rows = parseConnectableProviders({
      providers: [
        {
          id: "anthropic",
          label: "Anthropic",
          authKinds: ["api_key"],
          connectCards: [
            {
              cardId: "anthropic-api",
              title: "Anthropic API",
              subtitle: "Direct Anthropic API key",
              auth: "api_key",
            },
          ],
        },
      ],
    });

    const defs = providerDefs(rows);
    expect(defs.map((d) => d.id)).toEqual(["anthropic-api"]);
    // No Claude OAuth card or Quick Add chip when only the API key extension is installed.
    expect(defs.find((d) => d.id === "claude-code")).toBeUndefined();
    expect(quickAddProvidersFromAvailable(rows)).toEqual([]);
  });

  it("renders brand-new manifest connectCards (OAuth, device_code, quickAdd) with zero UI edits", () => {
    const rows = parseConnectableProviders({
      providers: [
        {
          id: "acme-ai",
          label: "Acme AI",
          authKinds: ["oauth", "device_code"],
          connectCards: [
            {
              cardId: "acme-oauth",
              title: "Acme Subscription",
              subtitle: "Sign in to your Acme plan",
              auth: "oauth",
              quickAdd: true,
              quickAddOrder: 1,
              oauthProviderLabel: "Acme Cloud",
            },
            {
              cardId: "acme-device",
              title: "Acme Device",
              subtitle: "Approve with a one-time code",
              auth: "device_code",
              deviceVerifyUrl: "https://acme.invalid/login/device",
            },
          ],
          uiMeta: {
            displayName: "Acme AI",
            logo: "acme-ai",
            headerChipMode: "usage",
          },
        },
      ],
    });

    const defs = providerDefs(rows);
    expect(defs.map((d) => d.id)).toEqual(["acme-oauth", "acme-device"]);
    expect(defs[0]).toMatchObject({
      id: "acme-oauth",
      auth: "browser-oauth",
      oauthProvider: "acme-ai",
      oauthProviderLabel: "Acme Cloud",
    });
    expect(defs[1]).toMatchObject({
      id: "acme-device",
      deviceSignIn: true,
      deviceVerifyUrl: "https://acme.invalid/login/device",
    });
    expect(quickAddProvidersFromAvailable(rows)).toEqual([
      { setupId: "acme-oauth", name: "Acme Cloud", logo: "acme-ai" },
    ]);
    expect(setupIdForProvider({ provider: "acme-ai", type: "oauth" }, defs)).toBe("acme-oauth");
  });

  it("drives keyless config detection from active manifest catalogWithoutAuth or keyless connectCards", () => {
    const rows = parseConnectableProviders({
      providers: [
        {
          id: "ollama",
          label: "Ollama",
          authKinds: ["custom"],
          connectCards: [{ cardId: "ollama", provider: "ollama", title: "Ollama", auth: "keyless" }],
          uiMeta: { displayName: "Ollama", logo: "ollama", familyId: "Ollama", headerChipMode: "none" },
        },
        { id: "local-vllm", label: "Local vLLM", authKinds: ["api_key"], catalogWithoutAuth: true },
        { id: "anthropic", label: "Anthropic", authKinds: ["api_key"], catalogWithoutAuth: false },
      ],
    });
    const keylessIds = keylessProviderIdsFromAvailable(rows);
    expect(keylessIds.has("ollama")).toBe(true);
    expect(keylessIds.has("local-vllm")).toBe(true);
    expect(providerDefs(rows).find((d) => d.id === "ollama")).toBeUndefined();
    expect(configEntryRunsWithoutKey("local-vllm", { baseUrl: "https://vllm.internal/v1" }, keylessIds)).toBe(true);
    expect(configEntryRunsWithoutKey("anthropic", { baseUrl: "https://api.anthropic.com" }, keylessIds)).toBe(false);
  });

  it("aligns header family labels with #986 uiMeta.familyId (Anthropic -> Claude, Moonshot AI -> Kimi API)", () => {
    const accounts: ProviderAccountsMap = {
      byProvider: {},
      byProfile: {
        "anthropic:default": {
          provider: "anthropic",
          profileSource: "oauth",
          email: "claude@example.com",
          fetchedAt: 0,
          headerChipMode: "usage",
        },
      },
      providerIds: ["anthropic"],
      headerChipModes: { anthropic: "usage" },
      providerDisplays: {
        anthropic: { displayName: "Anthropic", logo: "anthropic", familyId: "Claude" },
      },
    };
    const chips = buildHeaderChips({ providers: [], accounts });
    expect(chips).toHaveLength(1);
    expect(chips[0]?.family).toBe("Claude");
  });
});

describe("Slice 6C — metadata-driven header chips & absent-extension hiding", () => {
  const zero = () => ({ totalTokens: 0, sessionCount: 0 });

  it("dispatches dynamic token-count providers from headerChipModes + tokenUsageByProvider", () => {
    const accounts: ProviderAccountsMap = {
      byProvider: {},
      byProfile: {
        "acme-local:default": {
          provider: "acme-local",
          profileSource: "api_key",
          customName: "Lab Box",
          fetchedAt: 0,
          headerChipMode: "token-count",
        },
      },
      providerIds: ["acme-local"],
      headerChipModes: { "acme-local": "token-count" },
      providerDisplays: { "acme-local": { displayName: "Acme Local" } },
    };

    const chips = buildHeaderChips({
      providers: [],
      accounts,
      tokenUsageByProvider: {
        "acme-local": { hour: zero(), day: { totalTokens: 18_400, sessionCount: 3 }, week: zero() },
      },
    });

    expect(chips).toHaveLength(1);
    expect(chips[0]).toMatchObject({
      family: "Acme Local",
      providerId: "acme-local",
      profileId: "acme-local:default",
      countsTokens: true,
      headerChipMode: "token-count",
    });
    expect(headerChipSuppliesUsage(chips[0]!)).toBe(false);
    expect(tileValueText(headerChipTileState(chips[0]!, null))).toBe("18k tokens");
  });

  it("hides extension_not_installed accounts from header tiles even if stale usage snapshots exist", () => {
    const accounts: ProviderAccountsMap = {
      byProvider: {},
      byProfile: {
        "openai-codex:default": {
          provider: "openai-codex",
          profileSource: "oauth",
          email: "codex@example.com",
          fetchedAt: 0,
          extensionStatus: "extension_not_installed",
          missingExtensionHint: "ChatGPT extension is not installed.",
        },
        "anthropic:default": {
          provider: "anthropic",
          profileSource: "oauth",
          email: "claude@example.com",
          fetchedAt: 0,
          extensionStatus: "installed",
        },
      },
      profiles: {
        "openai-codex:default": {
          id: "openai-codex:default",
          provider: "openai-codex",
          type: "oauth",
          extensionStatus: "extension_not_installed",
        },
        "anthropic:default": {
          id: "anthropic:default",
          provider: "anthropic",
          type: "oauth",
          extensionStatus: "installed",
        },
      },
      providerIds: ["anthropic"],
      headerChipModes: { anthropic: "usage" },
    };
    const staleSnaps: ProviderUsageSnapshot[] = [
      {
        provider: "openai-codex",
        displayName: "ChatGPT",
        profileId: "openai-codex:default",
        windows: [{ label: "5h", usedPercent: 55 }],
      },
      {
        provider: "anthropic",
        displayName: "Claude",
        profileId: "anthropic:default",
        windows: [{ label: "5h", usedPercent: 20 }],
      },
    ];

    const chips = buildHeaderChips({ providers: staleSnaps, accounts });
    expect(chips.map((c) => c.profileId)).toEqual(["anthropic:default"]);
  });

  it("emits zero chips for providers declared with headerChipMode: none", () => {
    const accounts: ProviderAccountsMap = {
      byProvider: {},
      byProfile: {
        "brave:default": {
          provider: "brave",
          profileSource: "api_key",
          fetchedAt: 0,
          headerChipMode: "none",
        },
      },
      providerIds: ["brave"],
      headerChipModes: { brave: "none" },
    };

    const chips = buildHeaderChips({ providers: [], accounts });
    expect(chips).toHaveLength(0);
  });
});

describe("Slice 6D — graceful absence UI, availability verdicts & static brand fallbacks", () => {
  it("AccountStatusBadge renders Extension not installed ahead of Signed out (never Signed out)", () => {
    render(
      <AccountStatusBadge
        profileId="openai-codex:default"
        extensionNotInstalled
        missingExtensionHint="ChatGPT extension is not installed."
        signedOut
        formatRemaining={() => "5m"}
      />,
    );

    const badge = screen.getByText("Extension not installed");
    expect(badge).toBeTruthy();
    expect(screen.queryByText("Signed out")).toBeNull();
    expect(badge.closest("[data-extension-not-installed]")?.getAttribute("title")).toBe(
      "ChatGPT extension is not installed.",
    );
  });

  it("AccountActionBar shows missingExtensionHint notice, disables Test/Refresh/Reconnect, and keeps Remove enabled", () => {
    const onRemoveClick = vi.fn();
    render(
      <AccountActionBar
        actions={{
          profileId: "openai-codex:default",
          providerName: "ChatGPT",
          accountName: "Work ChatGPT",
          isOAuth: true,
          extensionNotInstalled: true,
          missingExtensionHint: "ChatGPT extension is not installed.",
          signedOut: true,
          onSignInAgain: vi.fn(),
          onTest: vi.fn(),
          onRefresh: vi.fn(),
          canDisable: true,
          onTurnOff: vi.fn(),
          onRemoveClick,
        }}
      />,
    );

    expect(screen.getByText(/ChatGPT extension is not installed\./)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Test" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Refresh" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Sign in again" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: /Turn off/i })).toBeNull();

    const removeBtn = screen.getByRole("button", { name: "Remove" }) as HTMLButtonElement;
    expect(removeBtn.disabled).toBe(false);
    fireEvent.click(removeBtn);
    expect(onRemoveClick).toHaveBeenCalledTimes(1);
  });

  it("says an API key its provider never uses is not used, and advises no extension for it", () => {
    const hint = "Claude on Vertex AI uses this computer's Google Cloud login, not an API key.";
    render(
      <>
        <AccountStatusBadge
          profileId="anthropic-vertex:default"
          extensionNotInstalled
          keyNeverUsed
          missingExtensionHint={hint}
          formatRemaining={() => "5m"}
        />
        <AccountActionBar
          actions={{
            profileId: "anthropic-vertex:default",
            providerName: "Claude on Vertex AI",
            accountName: "Work key",
            extensionNotInstalled: true,
            keyNeverUsed: true,
            missingExtensionHint: hint,
            canDisable: true,
            onRemoveClick: vi.fn(),
          }}
        />
      </>,
    );

    expect(screen.getByText("API key not used").closest("[title]")?.getAttribute("title")).toBe(hint);
    expect(screen.getByText(`${hint} You can remove this account.`)).toBeTruthy();
    expect(screen.queryByText(/extension/i)).toBeNull();
    expect((screen.getByRole("button", { name: "Remove" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("AccountStatusBadge renders No longer supported for retired providers ahead of Extension not installed and Signed out", () => {
    const notice = "Gemini CLI sign-in is no longer supported. Use Antigravity or a Google Gemini API key instead.";
    render(
      <AccountStatusBadge
        profileId="google-gemini-cli:default"
        extensionNotInstalled
        extensionRetired
        missingExtensionHint={notice}
        signedOut
        formatRemaining={() => "5m"}
      />,
    );

    const badge = screen.getByText("No longer supported");
    expect(badge).toBeTruthy();
    expect(screen.queryByText("Extension not installed")).toBeNull();
    expect(screen.queryByText("Signed out")).toBeNull();
    expect(badge.closest("[data-extension-retired]")?.getAttribute("title")).toBe(notice);
  });

  it("AccountActionBar retired-provider branch shows only the plain notice line and a single Remove button", () => {
    const notice = "Gemini CLI sign-in is no longer supported. Use Antigravity or a Google Gemini API key instead.";
    const onDisconnectClick = vi.fn();
    const onRemoveFromPool = vi.fn();
    render(
      <AccountActionBar
        actions={{
          profileId: "google-gemini-cli:default",
          providerName: "Gemini CLI OAuth",
          accountName: "you@example.com",
          isOAuth: true,
          extensionNotInstalled: true,
          extensionRetired: true,
          missingExtensionHint: notice,
          signedOut: true,
          onSignInAgain: vi.fn(),
          onTest: vi.fn(),
          onRefresh: vi.fn(),
          canDisable: true,
          onTurnOff: vi.fn(),
          poolName: "Default Pool",
          onRemoveFromPool,
          onDisconnectClick,
        }}
      />,
    );

    expect(screen.getByText(notice)).toBeTruthy();
    expect(screen.queryByText(/reinstall the extension/i)).toBeNull();
    expect(screen.queryByRole("button", { name: "Test" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Sign in again" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reconnect" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Remove from/i })).toBeNull();
    expect(screen.queryByRole("button", { name: "Disconnect" })).toBeNull();

    const removeBtn = screen.getByRole("button", { name: "Remove" }) as HTMLButtonElement;
    expect(removeBtn.disabled).toBe(false);
    fireEvent.click(removeBtn);
    expect(onDisconnectClick).toHaveBeenCalledTimes(1);
    expect(onRemoveFromPool).not.toHaveBeenCalled();
  });

  it("modelAvailabilityPresentation renders Extension not installed (amber, unusable) even when verdict.enabled is false", () => {
    const pres = modelAvailabilityPresentation(
      {
        verdict: {
          automatic: false,
          pickable: false,
          enabled: false,
          canBill: false,
          billingPhrase: "in_your_plan",
          reason: "extension_not_installed",
          explanation: "ChatGPT extension is not installed.",
        },
      },
      Date.now(),
    );
    expect(pres).toEqual({
      chip: {
        text: "Extension not installed",
        tone: "automatic",
        title: "ChatGPT extension is not installed.",
      },
      unusable: true,
    });

    const legacy = availabilityPresentation(
      { state: "unavailable", reason: "extension_not_installed" },
      Date.now(),
    );
    expect(legacy?.chip?.text).toBe("Extension not installed");
    expect(legacy?.chip?.tone).toBe("automatic");
    expect(legacy?.unusable).toBe(true);
  });

  it("harnesses standingOf preserves extension-not-installed cleanly", () => {
    expect(standingOf({ state: "extension-not-installed" }, Date.now())).toBe("extension-not-installed");
  });

  it("keeps static brand fallbacks intact for via CLIProxyAPI and uninstalled accounts", () => {
    expect(providerDisplayName("anthropic")).toBe("Claude");
    expect(providerDisplayName("openai-codex")).toBe("ChatGPT");
    expect(providerDisplayName("google-antigravity")).toBe("Google Antigravity");
    expect(providerDisplayName("google-gemini-cli")).toBe("Gemini CLI OAuth");
    expect(PROVIDER_LOGOS["anthropic"]).toBeTruthy();
    expect(PROVIDER_LOGOS["openai-codex"]).toBeTruthy();
    expect(PROVIDER_LOGOS["google-antigravity"]).toBeTruthy();
    expect(accountServiceLogoId({ provider: "anthropic" })).toBe("anthropic");
  });
});
