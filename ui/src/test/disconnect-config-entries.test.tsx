// @vitest-environment jsdom
/**
 * T-1209: Accounts UI disconnect confirms `1p.json` entries (`models.providers.<id>`, `auth.profiles.*`,
 * `auth.order.*`) before removing them and re-sends `confirmConfigEntries` on confirm.
 */
import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DisconnectConfigEntriesDialog } from "@/components/settings/DisconnectConfigEntriesDialog";
import { configCleanupNoticeOf, configEntriesConfirmOf } from "@/gateway/disconnectConfigEntries";

type ModalProps = {
  profileId?: string;
  routerBilling?: ReactNode;
  actions?: import("@/components/provider-detail/AccountActionBar").AccountDetailActions;
};

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}) },
    routing: {
      getTable: vi.fn(async () => ({ providerOrder: [], rules: [], lists: [] })),
      setTable: vi.fn(async (_table: unknown) => undefined),
    },
    toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
    modal: null as ModalProps | null,
  };
});

vi.mock("sonner", () => ({ toast: state.toast }));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/gateway/routing", () => ({ useRoutingApi: () => state.routing }));
vi.mock("@/gateway/providerUsage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/providerUsage")>()),
  invalidateProviderUsage: vi.fn(),
  clearAccountCooldown: vi.fn(async () => undefined),
}));
vi.mock("@/gateway/jobsApi", () => ({
  useProviderCooldowns: () => ({}),
  useProviderHealth: () => ({ data: { updatedAt: Date.now(), issues: [] }, loading: false }),
  useProviderUsage: () => ({ data: { updatedAt: Date.now(), providers: [] }, loading: false }),
}));
vi.mock("@/site-assist/schema", () => ({ defineAssist: (definition: unknown) => definition }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ ASSIST_PILL_CLASS: "", AssistPromptButton: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("@/components/ModelPickerModal", () => ({ isModelFresh: () => true, modelVersion: () => 1 }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/components/add-account/AddAccountDialog", () => ({ AddAccountDialog: () => null }));
vi.mock("@/components/ProviderDetailModal", async () => {
  const { AccountActionBar } = await import("@/components/provider-detail/AccountActionBar");
  return {
    ProviderDetailModal: (props: ModalProps) => {
      state.modal = props;
      return (
        <div data-test-modal>
          {props.actions ? <AccountActionBar actions={props.actions} /> : null}
          {props.routerBilling}
        </div>
      );
    },
  };
});

import { ProvidersSection } from "@/components/settings/ProvidersSection";

beforeEach(() => {
  state.request.mockReset();
  state.toast.success.mockReset();
  state.toast.error.mockReset();
  state.toast.info.mockReset();
  state.modal = null;
});

afterEach(cleanup);

describe("configEntriesConfirmOf", () => {
  it("parses a config_entries_remove_confirm refusal and ignores unrelated responses", () => {
    expect(configEntriesConfirmOf({ ok: true })).toBeUndefined();
    expect(configEntriesConfirmOf({ ok: false, error: { code: "other" } })).toBeUndefined();
    expect(
      configEntriesConfirmOf({
        ok: false,
        error: {
          code: "config_entries_remove_confirm",
          message: "Disconnecting 1p-provider also removes these 1p.json entries: models.providers.1p-provider.",
          details: {
            provider: "1p-provider",
            configEntries: ["models.providers.1p-provider", "auth.profiles.1p-provider:default"],
          },
        },
      }),
    ).toEqual({
      provider: "1p-provider",
      configEntries: ["models.providers.1p-provider", "auth.profiles.1p-provider:default"],
      message: "Disconnecting 1p-provider also removes these 1p.json entries: models.providers.1p-provider.",
    });
  });

  it("fails closed when configEntries is empty or malformed", () => {
    expect(
      configEntriesConfirmOf({
        ok: false,
        error: { code: "config_entries_remove_confirm", details: { provider: "x", configEntries: [] } },
      }),
    ).toBeUndefined();
  });
});

describe("DisconnectConfigEntriesDialog", () => {
  it("lists every 1p.json entry, keeps on Cancel, and passes the exact entry list on Confirm", async () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    const entries = [
      "models.providers.1p-provider",
      "auth.profiles.1p-provider:default",
      "auth.order.1p-provider",
    ];
    render(
      <DisconnectConfigEntriesDialog
        name="1p-provider"
        ask={{
          provider: "1p-provider",
          configEntries: entries,
          message: "Disconnecting 1p-provider also removes these 1p.json entries.",
        }}
        onCancel={onCancel}
        onConfirm={onConfirm}
      />,
    );

    const dialog = screen.getByRole("alertdialog");
    expect(dialog.textContent).toContain("Disconnect 1p-provider and remove 1p.json entries?");
    for (const entry of entries) {
      expect(dialog.textContent).toContain(entry);
    }

    fireEvent.click(screen.getByRole("button", { name: "Keep" }));
    await waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
    expect(onConfirm).not.toHaveBeenCalled();

    cleanup();
    onCancel.mockReset();
    render(
      <DisconnectConfigEntriesDialog
        name="1p-provider"
        ask={{
          provider: "1p-provider",
          configEntries: entries,
          message: "Disconnecting 1p-provider also removes these 1p.json entries.",
        }}
        onCancel={onCancel}
        onConfirm={onConfirm}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Disconnect and remove" }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledWith(entries));
  });
});

describe("ProvidersSection 1p.json disconnect confirm", () => {
  const entries = ["models.providers.custom-ep", "auth.profiles.custom-ep:default"];
  const row = {
    id: "custom-ep:default",
    provider: "custom-ep",
    source: "profile",
    type: "api_key",
    customName: "Custom EP",
    accountKind: "api",
  };

  it("shows every 1p.json entry on config_entries_remove_confirm and re-sends confirmConfigEntries on confirm", async () => {
    state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "onboard.status") return { ok: true, payload: { providers: [row] } };
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      if (method === "providers.usedFor") return { ok: false, error: { message: "unknown" } };
      if (method === "onboard.auth.remove") {
        if (Array.isArray(params?.confirmConfigEntries)) {
          return { ok: true, payload: { ok: true, removedConfigEntries: entries } };
        }
        return {
          ok: false,
          error: {
            code: "config_entries_remove_confirm",
            message: `Disconnecting custom-ep also removes these 1p.json entries: ${entries.join(", ")}.`,
            details: { provider: "custom-ep", configEntries: entries },
          },
        };
      }
      return { ok: true, payload: {} };
    });

    render(<ProvidersSection />);
    await waitFor(() => expect(screen.getAllByRole("button", { name: /: details$/ })).toHaveLength(1));

    const rowEl = document.querySelector(`[data-routing-row="${row.id}"]`) as HTMLElement;
    fireEvent.click(within(rowEl).getByRole("button", { name: /: details$/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect" }));
    const poolDialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(poolDialog).getByRole("button", { name: "Disconnect" }));

    const cfgDialog = await waitFor(() => {
      const dlg = document.querySelector("[data-disconnect-config-entries]") as HTMLElement | null;
      expect(dlg).not.toBeNull();
      return dlg!;
    });
    expect(cfgDialog.textContent).toContain("models.providers.custom-ep");
    expect(cfgDialog.textContent).toContain("auth.profiles.custom-ep:default");

    fireEvent.click(within(cfgDialog).getByRole("button", { name: "Disconnect and remove" }));

    await waitFor(() => {
      const removeCalls = state.request.mock.calls.filter(([m]) => m === "onboard.auth.remove");
      expect(removeCalls).toHaveLength(2);
      expect(removeCalls[1]?.[1]).toEqual({
        profileId: "custom-ep:default",
        confirmConfigEntries: entries,
      });
    });
  });

  it("configCleanupNoticeOf surfaces failed 1p.json cleanup and skipped entries", () => {
    expect(configCleanupNoticeOf({ ok: true, payload: { configCleanupFailed: true } }, "Custom EP")).toMatchObject({
      kind: "error",
      message: expect.stringContaining("1p.json could not be updated"),
    });
    expect(
      configCleanupNoticeOf({ ok: true, payload: { skippedConfigEntries: ["models.providers.custom-ep"] } }, "Custom EP"),
    ).toMatchObject({
      kind: "info",
      message: expect.stringContaining("models.providers.custom-ep"),
    });
    expect(configCleanupNoticeOf({ ok: true, payload: {} }, "Custom EP")).toBeUndefined();
  });
});
