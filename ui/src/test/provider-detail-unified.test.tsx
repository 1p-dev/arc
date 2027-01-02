/** @vitest-environment jsdom */

/**
 * Verifies the unified account window (`ProviderDetailModal` with header action
 * strip, `Used for` switches, and `Agent access`) and its standalone controller
 * (`ConnectedProviderDetailModal`, used by the header's `ProviderStatusDetails`).
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}) },
    toast: { success: vi.fn(), error: vi.fn() },
    invalidateUsage: vi.fn(),
    clearCooldown: vi.fn(async () => undefined),
  };
});

vi.mock("sonner", () => ({ toast: state.toast }));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/gateway/jobsApi", () => ({
  invalidateProviderUsage: state.invalidateUsage,
  useProviderUsage: () => ({
    data: {
      updatedAt: Date.now(),
      providers: [
        {
          provider: "anthropic",
          profileId: "anthropic:d3",
          windows: [{ label: "Week", usedPercent: 100 }],
        },
      ],
    },
    loading: false,
    refreshing: false,
    error: null,
    refetch: vi.fn(),
  }),
}));
vi.mock("@/gateway/providerUsage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/providerUsage")>()),
  invalidateProviderUsage: state.invalidateUsage,
  clearAccountCooldown: state.clearCooldown,
}));
vi.mock("@/components/ProviderLogo", () => ({
  ProviderLogo: ({ name }: { name: string }) => <span>{name} logo</span>,
}));
vi.mock("@/components/add-account/AddAccountDialog", () => ({
  AddAccountDialog: () => null,
}));

import { AccountStatusBadge } from "@/components/provider-detail/account-status-badge";
import { ConnectedProviderDetailModal } from "@/components/provider-detail/ConnectedProviderDetailModal";
import { ProviderDetailModal } from "@/components/ProviderDetailModal";

const USED_FOR = {
  profileId: "anthropic:d3",
  stepOpen: false,
  rows: [
    { kind: "chat" as const, place: "routable" as const, routable: true, phrase: "in_your_plan" as const, canBill: false },
    {
      kind: "pdf-reading" as const,
      place: "routable" as const,
      routable: true,
      phrase: "in_your_plan" as const,
      canBill: false,
      position: 1,
    },
  ],
};

beforeEach(() => {
  state.request.mockReset();
  state.toast.success.mockReset();
  state.toast.error.mockReset();
  state.invalidateUsage.mockReset();
  state.clearCooldown.mockClear();
});

afterEach(cleanup);

describe("ProviderDetailModal unified layout", () => {
  it("renders flush action bar, Used for section (omitting duplicate Capabilities), Agent access, and Billing in right column", () => {
    const onClearCooldown = vi.fn();
    const onTest = vi.fn();
    render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="anthropic"
        profileId="anthropic:d3"
        title="Claude"
        customName="D3"
        account={{
          provider: "anthropic",
          profileId: "anthropic:d3",
          profileSource: "oauth",
          email: "d3@example.com",
          planLabel: "Claude Max 20x",
          fetchedAt: 1,
        }}
        accountKind="subscription"
        uses={USED_FOR.rows}
        usedFor={{
          answer: USED_FOR,
          accountName: "D3",
          biller: "Claude",
          nameOf: () => undefined,
          onSwitch: async () => {},
        }}
        agentUse={{ allowed: true, default: "on" }}
        onSetAgentUse={() => {}}
        actions={{
          profileId: "anthropic:d3",
          providerName: "Claude",
          accountName: "D3",
          isOAuth: true,
          canDisable: true,
          cooldownDescription: "Weekly usage limit reached.",
          onClearCooldown,
          onTest,
          onRefresh: () => {},
          onTurnOff: () => {},
          onRemoveClick: () => {},
        }}
      />,
    );

    const dialog = screen.getByRole("dialog");
    // Action bar carries Clear cooldown, Test, Refresh, Turn off, Remove.
    const actionBar = dialog.querySelector('[data-provider-detail-actions="anthropic:d3"]') as HTMLElement;
    expect(actionBar).not.toBeNull();
    fireEvent.click(within(actionBar).getByRole("button", { name: "Clear cooldown" }));
    expect(onClearCooldown).toHaveBeenCalledTimes(1);
    fireEvent.click(within(actionBar).getByRole("button", { name: "Test" }));
    expect(onTest).toHaveBeenCalledTimes(1);
    expect(within(actionBar).getByRole("button", { name: "Refresh" })).toBeInTheDocument();
    expect(within(actionBar).getByRole("button", { name: "Turn off" })).toBeInTheDocument();
    expect(within(actionBar).getByRole("button", { name: "Remove" })).toBeInTheDocument();

    // Left column has Used for + Agent access, and omits Usage and duplicate What it can do chips.
    const left = dialog.querySelector('[data-provider-detail-column="use"]') as HTMLElement;
    expect(within(left).getByText("Used automatically for")).toBeInTheDocument();
    expect(within(left).getByText("Agent access")).toBeInTheDocument();
    expect(within(left).queryByText("Usage")).toBeNull();
    expect(within(left).queryByText("What it can do")).toBeNull();

    // Right column leads with Usage above Billing and Account facts.
    const right = dialog.querySelector('[data-provider-detail-column="facts"]') as HTMLElement;
    expect(Array.from(right.querySelectorAll("h3")).map((h) => h.textContent)).toEqual(["Usage", "Billing", "Account"]);
    expect(within(right).getByText("Billing")).toBeInTheDocument();
    expect(within(right).getByText("Account")).toBeInTheDocument();
  });

  it("says the router covers off uses on a derived router account instead of Off", () => {
    const routerUsedFor = {
      profileId: "cliproxy:a1",
      stepOpen: false,
      rows: [
        {
          kind: "chat" as const,
          place: "not_routable" as const,
          routable: false,
          phrase: "in_your_plan" as const,
          canBill: false,
          decidedBy: "account" as const,
          why: "plan_covers" as const,
          coveredBy: ["anthropic:frank", "openai-codex:sent"],
        },
        {
          kind: "image-generation" as const,
          place: "not_routable" as const,
          routable: false,
          phrase: "in_your_plan" as const,
          canBill: false,
          decidedBy: "account" as const,
          why: "plan_covers" as const,
          coveredBy: ["openai-codex:sent"],
        },
      ],
    };

    render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="anthropic"
        profileId="anthropic:via:cliproxy:a1"
        title="Claude"
        customName="Frank"
        viaLabel="CLIProxyAPI"
        accountKind="subscription"
        uses={routerUsedFor.rows}
        usedFor={{
          answer: routerUsedFor,
          accountName: "Frank",
          biller: "Claude",
          nameOf: (id) => (id === "anthropic:frank" ? "Frank" : id === "openai-codex:sent" ? "SENT" : undefined),
          onSwitch: async () => {},
        }}
      />,
    );

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Through CLIProxyAPI")).toBeInTheDocument();
    expect(within(dialog).getByText("Through")).toBeInTheDocument();
    expect(within(dialog).getByText("CLIProxyAPI")).toBeInTheDocument();
    expect(within(dialog).getByRole("switch", { name: /^Chat:/ })).not.toBeChecked();
    expect(within(dialog).getByRole("switch", { name: /^Making images:/ })).not.toBeChecked();
    expect(dialog.textContent).not.toContain("via:cliproxy:a1");
    expect(within(dialog).queryByText("Management key")).toBeNull();
  });

  it("says beside Through that the router refused its management key, and that chat carries on (T-1209)", () => {
    render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="anthropic"
        profileId="anthropic:via:cliproxy:a6"
        title="Claude"
        viaLabel="CLIProxyAPI"
        accountKind="subscription"
        routerManagementHeldUntil={Date.now() + 30 * 60 * 1000}
      />,
    );
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Management key")).toBeInTheDocument();
    expect(dialog.textContent).toMatch(/refused the management key/);
    expect(dialog.textContent).toMatch(/Chat through these accounts carries on/);
  });
});

describe("ConnectedProviderDetailModal (header status panel entry point)", () => {
  it("loads live account state and wires Clear cooldown, Used for switch, and Agent access", async () => {
    const onChanged = vi.fn();
    state.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [
              {
                provider: "anthropic",
                profileId: "anthropic:d3",
                source: "profile",
                type: "oauth",
                customName: "D3",
                accountKind: "subscription",
                agentUse: { allowed: true, default: "on" },
                account: {
                  provider: "anthropic",
                  profileId: "anthropic:d3",
                  profileSource: "oauth",
                  email: "d3@example.com",
                  planLabel: "Claude Max 20x",
                  fetchedAt: 1,
                },
              },
            ],
          },
        };
      }
      if (method === "providers.usedFor") {
        return { ok: true, payload: { ok: true, ...USED_FOR } };
      }
      if (method === "providers.setAccountPlace") {
        return { ok: true, payload: { ok: true, clearedAllowed: [] } };
      }
      if (method === "providers.setAgentUse") {
        return {
          ok: true,
          payload: { ok: true, profileId: params.profileId, agentUse: { allowed: params.allowed, by: "operator", at: "2026-12-01T12:00:00Z" } },
        };
      }
      return { ok: true, payload: {} };
    });

    render(
      <ConnectedProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="anthropic"
        profileId="anthropic:d3"
        title="Claude"
        cooldown={{
          profileId: "anthropic:d3",
          provider: "anthropic",
          label: "d3",
          reason: "weekly-limit",
          until: Date.now() + 2 * 60 * 60 * 1000,
        }}
        onChanged={onChanged}
      />,
    );

    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(within(dialog).getByText("Used automatically for")).toBeInTheDocument());
    await waitFor(() => expect(within(dialog).getByText("Agent access")).toBeInTheDocument());

    fireEvent.click(within(dialog).getByRole("button", { name: "Clear cooldown" }));
    await waitFor(() => expect(state.clearCooldown).toHaveBeenCalledWith(state.gateway, "anthropic:d3"));

    fireEvent.click(within(dialog).getByRole("switch", { name: /^Reading PDFs:/ }));
    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("providers.setAccountPlace", {
        profileId: "anthropic:d3",
        kind: "pdf-reading",
        place: "not_routable",
      }),
    );

    fireEvent.click(within(dialog).getByRole("switch", { name: /^Let my agents use it:/ }));
    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("providers.setAgentUse", {
        profileId: "anthropic:d3",
        allowed: false,
      }),
    );
    expect(onChanged).toHaveBeenCalled();
  });

  describe("an account that counts as on a plan, when its uses can't be read", () => {
    const openOllama = async (over: Record<string, unknown>) => {
      state.request.mockImplementation(async (method: string) => {
        if (method === "onboard.status") {
          const account = { plan: "always", planUnlessDeclined: true };
          const row = {
            provider: "cloud-ollama",
            profileId: "cloud-ollama:default",
            source: "profile",
            type: "api_key",
            accountKind: "subscription",
            catalogueAccount: account,
            ...over,
          };
          return { ok: true, payload: { providers: [row] } };
        }
        return { ok: false, error: { message: "no" } };
      });
      render(
        <ConnectedProviderDetailModal
          open
          onOpenChange={() => {}}
          providerId="cloud-ollama"
          profileId="cloud-ollama:default"
          title="Ollama Cloud"
          fallbackUses={[{ kind: "chat", phrase: "in_your_plan" }]}
        />,
      );
      const dialog = await screen.findByRole("dialog");
      await waitFor(() => expect(state.request).toHaveBeenCalledWith("providers.usedFor", { profileId: "cloud-ollama:default" }));
      return dialog;
    };

    it("doesn't say Yes for anybody, and still says a saved No", async () => {
      const dialog = await openOllama({ accountPlan: true });
      await waitFor(() => expect(dialog.querySelector("[data-account-kind]")).not.toBeNull());
      expect(within(dialog).queryByText("On a plan")).toBeNull();
      cleanup();
      const declined = await openOllama({ accountPlanDeclined: true });
      expect((await within(declined).findByText("On a plan")).nextElementSibling).toHaveTextContent("No");
    });

    it("says nothing of its billing while the question may still be open", async () => {
      const dialog = await openOllama({ accountPlan: true, placeStepOpen: true });
      await waitFor(() => expect(dialog.querySelector("[data-provider-billing]")).toBeNull());
      expect(dialog.querySelector("[data-account-kind]")).toBeNull();
    });
  });

  it("treats an expired disabled.until as on with no Off until chip in AccountStatusBadge and ConnectedProviderDetailModal", async () => {
    const expiredUntil = Date.parse("2026-11-19T12:00:00Z");
    const now = Date.parse("2026-12-01T15:00:00Z");

    const { container } = render(
      <AccountStatusBadge
        profileId="google:default"
        operatorDisabled={{ until: expiredUntil }}
        nowMs={now}
        formatRemaining={() => "1h"}
      />,
    );
    expect(container.textContent).toBe("");
    expect(screen.queryByText(/Off until/i)).not.toBeInTheDocument();

    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [
              {
                provider: "google",
                profileId: "google:default",
                type: "api_key",
                source: "profile",
                accountKind: "api",
                disabled: { until: expiredUntil, setAt: expiredUntil - 3600_000 },
              },
            ],
          },
        };
      }
      if (method === "providers.usedFor") {
        return { ok: true, payload: { ok: true, profileId: "google:default", stepOpen: false, rows: [] } };
      }
      return { ok: true, payload: {} };
    });

    render(
      <ConnectedProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="google"
        profileId="google:default"
        title="Google"
      />,
    );

    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Turn off" })).toBeInTheDocument());
    expect(within(dialog).queryByText(/Off until/i)).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Turn back on" })).not.toBeInTheDocument();
  });

  it("wires the parent router name into Used for on a derived router account modal", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [
              {
                provider: "cliproxy",
                profileId: "cliproxy:default",
                type: "api_key",
                source: "profile",
                customName: "CLIProxyAPI",
                accountKind: "subscription",
                routerType: "cliproxy",
              },
              {
                provider: "anthropic",
                profileId: "anthropic:via:cliproxy:a1",
                type: "oauth",
                source: "profile",
                customName: "Frank",
                accountKind: "subscription",
                via: {
                  adapter: "cliproxy",
                  connectionProfileId: "cliproxy:default",
                  prefix: "a1",
                  ref: "a1",
                  label: "CLIProxyAPI",
                },
              },
            ],
          },
        };
      }
      if (method === "providers.usedFor") {
        return {
          ok: true,
          payload: {
            ok: true,
            profileId: "anthropic:via:cliproxy:a1",
            stepOpen: false,
            rows: [
              {
                kind: "chat",
                place: "not_routable",
                routable: false,
                phrase: "in_your_plan",
                canBill: false,
                decidedBy: "account",
                why: "plan_covers",
                coveredBy: ["anthropic:frank"],
              },
              {
                kind: "image-generation",
                place: "not_routable",
                routable: false,
                phrase: "in_your_plan",
                canBill: false,
                decidedBy: "account",
                why: "placed_off",
              },
            ],
          },
        };
      }
      return { ok: true, payload: {} };
    });

    render(
      <ConnectedProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="anthropic"
        profileId="anthropic:via:cliproxy:a1"
        title="Claude"
      />,
    );

    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(within(dialog).getByText("Through CLIProxyAPI")).toBeInTheDocument());
    expect(within(dialog).getByText("Managed in CLIProxyAPI")).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: /^Remove$/i })).toBeNull();
  });

  it("removes Used for rows in ConnectedProviderDetailModal when the read-back after a save fails", async () => {
    let usedForReads = 0;
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [{ id: "anthropic:d3", provider: "anthropic", source: "profile", accountKind: "subscription" }],
          },
        };
      }
      if (method === "providers.usedFor") {
        usedForReads += 1;
        if (usedForReads === 1) {
          return {
            ok: true,
            payload: {
              ok: true,
              profileId: "anthropic:d3",
              stepOpen: false,
              rows: [
                {
                  kind: "chat",
                  place: "routable",
                  routable: true,
                  phrase: "in_your_plan",
                  canBill: false,
                  decidedBy: "account",
                  position: 1,
                },
              ],
            },
          };
        }
        return { ok: false, error: { message: "read-back failed" } };
      }
      if (method === "providers.setAccountPlace") {
        return { ok: true, payload: { ok: true, profileId: "anthropic:d3", kind: "chat", place: "not_routable", clearedAllowed: [] } };
      }
      return { ok: true, payload: {} };
    });

    render(
      <ConnectedProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="anthropic"
        profileId="anthropic:d3"
        title="Claude"
      />,
    );

    const dialog = await screen.findByRole("dialog");
    const chatSwitch = await within(dialog).findByRole("switch", { name: /^Chat:/ });
    fireEvent.click(chatSwitch);

    await waitFor(() => expect(dialog.querySelector("[data-provider-detail-used-for]")).toBeNull());
  });

  it("re-reads Used for rows in ConnectedProviderDetailModal when a reopened window's account queue empties", async () => {
    const liveRows = [
      {
        kind: "chat",
        place: "routable",
        routable: true,
        phrase: "in_your_plan",
        canBill: false,
        decidedBy: "account",
        position: 1,
      },
      {
        kind: "pdf-reading",
        place: "routable",
        routable: true,
        phrase: "in_your_plan",
        canBill: false,
        decidedBy: "account",
        position: 1,
      },
    ];
    const pendingWrites: Array<{ kind: string; finish: () => void }> = [];

    state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [{ id: "anthropic:d3", provider: "anthropic", source: "profile", accountKind: "subscription" }],
          },
        };
      }
      if (method === "providers.usedFor") {
        return {
          ok: true,
          payload: {
            ok: true,
            profileId: "anthropic:d3",
            stepOpen: false,
            rows: liveRows.map((r) => ({ ...r })),
          },
        };
      }
      if (method === "providers.setAccountPlace") {
        const kind = String(params?.kind);
        const place = String(params?.place);
        await new Promise<void>((resolve) => {
          pendingWrites.push({ kind, finish: resolve });
        });
        for (const row of liveRows) {
          if (row.kind === kind) {
            row.place = place;
            row.routable = place === "routable";
          }
        }
        return { ok: true, payload: { ok: true, profileId: "anthropic:d3", kind, place, clearedAllowed: [] } };
      }
      return { ok: true, payload: {} };
    });

    const first = render(
      <ConnectedProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="anthropic"
        profileId="anthropic:d3"
        title="Claude"
      />,
    );

    const dialog1 = await screen.findByRole("dialog");
    fireEvent.click(await within(dialog1).findByRole("switch", { name: /^Chat:/ }));
    await waitFor(() => expect(pendingWrites).toHaveLength(1));
    fireEvent.click(within(dialog1).getByRole("switch", { name: /^Reading PDFs:/ }));

    // Close and reopen the modal in a fresh instance while the first write is still in flight.
    first.unmount();
    render(
      <ConnectedProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="anthropic"
        profileId="anthropic:d3"
        title="Claude"
      />,
    );

    const dialog2 = await screen.findByRole("dialog");
    await within(dialog2).findByRole("switch", { name: /^Chat:/ });

    // Drain both queued writes from the closed first modal -> reopened modal re-reads when the queue empties.
    pendingWrites[0].finish();
    await waitFor(() => expect(pendingWrites).toHaveLength(2));
    pendingWrites[1].finish();

    await waitFor(() => {
      expect(within(dialog2).getByRole("switch", { name: /^Chat:/ })).toHaveAttribute("aria-checked", "false");
      expect(within(dialog2).getByRole("switch", { name: /^Reading PDFs:/ })).toHaveAttribute("aria-checked", "false");
    });
  });

  it("sends shown from ConnectedProviderDetailModal and shows stand-alone changed-terms message after runtime refusal", async () => {
    let phrase: "pay_per_use" | "plan_can_cost_extra" = "pay_per_use";
    state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [{ id: "anthropic:d3", provider: "anthropic", source: "profile", accountKind: "api" }],
          },
        };
      }
      if (method === "providers.usedFor") {
        return {
          ok: true,
          payload: {
            ok: true,
            profileId: "anthropic:d3",
            stepOpen: false,
            rows: [
              {
                kind: "chat",
                place: "not_routable",
                routable: false,
                phrase,
                canBill: true,
                decidedBy: "account",
              },
            ],
          },
        };
      }
      if (method === "providers.setAccountPlace") {
        if (params?.shown === "pay_per_use") {
          phrase = "plan_can_cost_extra";
          return {
            ok: false,
            error: {
              message: "This use bills differently now, so it wasn't switched on. Reload the page and try again.",
              details: { reason: "billing_changed", kind: "chat", phrase: "plan_can_cost_extra" },
            },
          };
        }
        return { ok: true, payload: { ok: true, profileId: "anthropic:d3", kind: "chat", place: "routable", clearedAllowed: [] } };
      }
      return { ok: true, payload: {} };
    });

    render(
      <ConnectedProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="anthropic"
        profileId="anthropic:d3"
        title="Claude"
      />,
    );

    const dialog = await screen.findByRole("dialog");
    fireEvent.click(await within(dialog).findByRole("switch", { name: /^Chat:/ }));
    const confirm1 = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirm1).getByRole("button", { name: "Use for chat" }));

    await waitFor(() =>
      expect(state.toast.error).toHaveBeenCalledWith(
        "Chat on Claude bills differently now, so this wasn't switched on. Switch it on again to see how.",
      ),
    );
    expect(state.request).toHaveBeenCalledWith("providers.setAccountPlace", {
      profileId: "anthropic:d3",
      kind: "chat",
      place: "routable",
      shown: "pay_per_use",
    });
  });

  it("shows the runtime's newer Used for answer when reopening ConnectedProviderDetailModal after a pre-send stop and an outside change", async () => {
    let readCount = 0;
    let allowedElsewhere = false;
    let pdfRoutable = true;
    const pendingWrites: Array<{ finish: () => void }> = [];

    state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [{ id: "anthropic:d3", provider: "anthropic", source: "profile", accountKind: "subscription" }],
          },
        };
      }
      if (method === "providers.usedFor") {
        readCount += 1;
        const imageRow = allowedElsewhere
          ? {
              kind: "image-generation",
              place: "routable",
              routable: true,
              phrase: "plan_can_cost_extra",
              canBill: true,
              decidedBy: "account",
            }
          : readCount >= 3
            ? {
                kind: "image-generation",
                place: "not_routable",
                routable: false,
                phrase: "plan_can_cost_extra",
                canBill: true,
                decidedBy: "account",
              }
            : {
                kind: "image-generation",
                place: "not_routable",
                routable: false,
                phrase: "in_your_plan",
                canBill: false,
                decidedBy: "account",
              };
        return {
          ok: true,
          payload: {
            ok: true,
            profileId: "anthropic:d3",
            stepOpen: false,
            rows: [
              {
                kind: "pdf-reading",
                place: pdfRoutable ? "routable" : "not_routable",
                routable: pdfRoutable,
                phrase: "in_your_plan",
                canBill: false,
                decidedBy: "account",
              },
              imageRow,
            ],
          },
        };
      }
      if (method === "providers.setAccountPlace") {
        await new Promise<void>((resolve) => pendingWrites.push({ finish: resolve }));
        if (params?.kind === "pdf-reading") {
          pdfRoutable = params.place === "routable";
        }
        return {
          ok: true,
          payload: {
            ok: true,
            profileId: "anthropic:d3",
            kind: params?.kind,
            place: params?.place,
            clearedAllowed: [],
          },
        };
      }
      return { ok: true, payload: {} };
    });

    const first = render(
      <ConnectedProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="anthropic"
        profileId="anthropic:d3"
        title="Claude"
      />,
    );

    const dialog1 = await screen.findByRole("dialog");
    fireEvent.click(await within(dialog1).findByRole("switch", { name: /^Reading PDFs:/ }));
    await waitFor(() => expect(pendingWrites).toHaveLength(1));
    fireEvent.click(within(dialog1).getByRole("switch", { name: /^Making images:/ }));

    // Close the window while the first save is still in flight.
    first.unmount();

    pendingWrites[0].finish();
    await waitFor(() =>
      expect(state.toast.error).toHaveBeenCalledWith(
        "Making images on Claude can add to a bill now, so this wasn't switched on. Switch it on again to allow it.",
      ),
    );

    // Later, Making images is allowed elsewhere and the person opens the header window again.
    allowedElsewhere = true;
    render(
      <ConnectedProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="anthropic"
        profileId="anthropic:d3"
        title="Claude"
      />,
    );

    const dialog2 = await screen.findByRole("dialog");
    await within(dialog2).findByRole("switch", { name: /^Making images:/ });
    expect(within(dialog2).getByRole("switch", { name: /^Making images:/ })).toHaveAttribute("aria-checked", "true");
  });

  it("shows billing and free-trial warnings in ConnectedProviderDetailModal when Ollama Cloud is switched off", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [
              {
                id: "cloud-ollama:paid",
                provider: "cloud-ollama",
                source: "profile",
                type: "api_key",
                providerSwitchedOff: true,
                switchOnCanBill: "any_use",
                switchOnEndsTrial: true,
              },
            ],
          },
        };
      }
      if (method === "providers.usedFor") {
        return { ok: true, payload: { profileId: "cloud-ollama:paid", stepOpen: false, rows: [] } };
      }
      return { ok: true, payload: {} };
    });

    render(
      <ConnectedProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="cloud-ollama"
        profileId="cloud-ollama:paid"
        title="Ollama Cloud"
      />,
    );

    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByRole("button", { name: /^Switch Ollama Cloud on$/ });
    expect(dialog.textContent).toContain("Can add to your bill once it's on.");
    expect(dialog.textContent).toContain("Turning this on ends your Player One free trial.");
  });

  it("shows beyond-plan billing and free-trial warnings in ConnectedProviderDetailModal for a token plan", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [
              {
                id: "minimax-portal:default",
                provider: "minimax-portal",
                source: "profile",
                type: "oauth",
                providerSwitchedOff: true,
                switchOnCanBill: "past_plan",
                switchOnEndsTrial: true,
              },
            ],
          },
        };
      }
      if (method === "providers.usedFor") {
        return { ok: true, payload: { profileId: "minimax-portal:default", stepOpen: false, rows: [] } };
      }
      return { ok: true, payload: {} };
    });

    render(
      <ConnectedProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="minimax-portal"
        profileId="minimax-portal:default"
        title="MiniMax Token Plan"
      />,
    );

    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByRole("button", { name: /^Switch MiniMax Token Plan on$/ });
    expect(dialog.textContent).toContain("Can add to your bill beyond your plan once it's on.");
    expect(dialog.textContent).toContain("Turning this on ends your Player One free trial.");
  });

  it("shows OpenCode Go's display name and unknown-past-plan + free-trial warnings in ConnectedProviderDetailModal", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [
              {
                id: "opencode-go:default",
                provider: "opencode-go",
                source: "profile",
                type: "oauth",
                providerSwitchedOff: true,
                switchOnCanBill: "unknown_past_plan",
                switchOnEndsTrial: true,
              },
            ],
          },
        };
      }
      if (method === "providers.usedFor") {
        return { ok: true, payload: { profileId: "opencode-go:default", stepOpen: false, rows: [] } };
      }
      return { ok: true, payload: {} };
    });

    render(
      <ConnectedProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="opencode-go"
        profileId="opencode-go:default"
        title="OpenCode Go"
      />,
    );

    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByRole("button", { name: /^Switch OpenCode Go on$/ });
    expect(dialog.textContent).toContain("Arc doesn't know whether it charges extra beyond your plan.");
    expect(dialog.textContent).toContain("Turning this on ends your Player One free trial.");
  });

  it("shows the unknown-past-plan and free-trial warnings in ConnectedProviderDetailModal when the provider is switched off", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [
              {
                id: "kimi:default",
                provider: "kimi",
                source: "profile",
                type: "oauth",
                providerSwitchedOff: true,
                switchOnCanBill: "unknown_past_plan",
                switchOnEndsTrial: true,
              },
            ],
          },
        };
      }
      if (method === "providers.usedFor") {
        return { ok: true, payload: { profileId: "kimi:default", stepOpen: false, rows: [] } };
      }
      return { ok: true, payload: {} };
    });

    render(
      <ConnectedProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="kimi"
        profileId="kimi:default"
        title="Kimi"
      />,
    );

    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByRole("button", { name: /^Switch Kimi Code on$/ });
    expect(dialog.textContent).toContain("Arc doesn't know whether it charges extra beyond your plan.");
    expect(dialog.textContent).toContain("Turning this on ends your Player One free trial.");
  });

  it("shows billing and free-trial warnings beside Turn back on when a single account is off, and hides them when neither applies", async () => {
    const renderAccount = async (providerRow: Record<string, unknown>) => {
      state.request.mockImplementation(async (method: string) => {
        if (method === "onboard.status") return { ok: true, payload: { providers: [providerRow] } };
        if (method === "providers.usedFor") {
          return { ok: true, payload: { profileId: providerRow.id, stepOpen: false, rows: [] } };
        }
        return { ok: true, payload: {} };
      });
      const view = render(
        <ConnectedProviderDetailModal
          open
          onOpenChange={() => {}}
          providerId={String(providerRow.provider)}
          profileId={String(providerRow.id)}
          title="OpenAI"
        />,
      );
      const dialog = await screen.findByRole("dialog");
      return { view, dialog };
    };

    const disabledBilling = await renderAccount({
      id: "openai:off",
      provider: "openai",
      source: "profile",
      type: "api_key",
      disabled: { until: null, setAt: 1_700_000_000_000 },
      switchOnCanBill: "any_use",
      switchOnEndsTrial: true,
    });
    await within(disabledBilling.dialog).findByRole("button", { name: /^Turn back on$/ });
    const warn = disabledBilling.dialog.querySelector('[data-turn-back-on-warning="openai:off"]');
    expect(warn?.textContent).toContain("Can add to your bill once it's on.");
    expect(warn?.textContent).toContain("Turning this on ends your Player One free trial.");
    disabledBilling.view.unmount();

    const disabledFree = await renderAccount({
      id: "openai:free",
      provider: "openai",
      source: "profile",
      type: "api_key",
      disabled: { until: null, setAt: 1_700_000_000_000 },
    });
    await within(disabledFree.dialog).findByRole("button", { name: /^Turn back on$/ });
    expect(disabledFree.dialog.querySelector('[data-turn-back-on-warning="openai:free"]')).toBeNull();
    expect(disabledFree.dialog.textContent).not.toContain("Can add to your bill");
    expect(disabledFree.dialog.textContent).not.toContain("Turning this on ends your Player One free trial.");
    disabledFree.view.unmount();
  });
});
