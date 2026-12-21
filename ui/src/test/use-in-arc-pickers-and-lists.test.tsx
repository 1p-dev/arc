import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { ModelPickerModal } from "@/components/ModelPickerModal";
import { ModelRoutingEditor } from "@/components/ModelRoutingEditor";
import { buildPickerFamilies, modelRowFacts } from "@/components/chat/model-picker/pickerRows";
import { AlsoUsedAutomatically } from "@/components/settings/AlsoUsedAutomatically";
import { hasAccount } from "@/components/settings/model-lists/kind-rows";
import { PoolAddAccountControl } from "@/components/settings/pools/PoolAddAccountControl";
import { buildWhatDecidesTrace } from "@/components/settings/what-decides-trace";
import { headerChipTileState } from "@/components/shell/provider-status/tile-state";
import { GatewayContext } from "@/gateway/store";
import type { ChatModelRow } from "@/lib/chatModelSwitches";
import type { ModelChoice, ProviderMeta } from "@/monitors/hooks";
import { standingOf } from "@/pages/admin/harnesses/model";

const MOCK_GW = {
  status: "connected",
  request: vi.fn().mockImplementation(async (method: string) => {
    if (method === "usage.status") {
      return { ok: true, payload: { updatedAt: Date.now(), providers: [] } };
    }
    if (method === "onboard.status") {
      return { ok: true, payload: { providers: [] } };
    }
    return { ok: true, payload: {} };
  }),
  on: vi.fn(() => () => {}),
  onStatus: vi.fn(() => () => {}),
} as never;

const OFF_IN_ARC_MODEL: ModelChoice = {
  id: "gemini-3-pro",
  name: "Gemini 3 Pro",
  provider: "google-antigravity",
  connected: true,
  verdict: {
    pickable: false,
    enabled: false,
    automatic: false,
    canBill: false,
    billingPhrase: "in_your_plan",
    reason: "not_used_in_arc",
    explanation: "Not used in Arc",
  },
};

const ACTIVE_CLAUDE_MODEL: ModelChoice = {
  id: "claude-sonnet-4-6",
  name: "Claude Sonnet 4.6",
  provider: "anthropic",
  connected: true,
  verdict: {
    pickable: true,
    enabled: true,
    automatic: true,
    canBill: false,
    billingPhrase: "in_your_plan",
    reason: "ok",
    explanation: "",
  },
};

const OFF_PROVIDER_META: ProviderMeta = {
  id: "google-antigravity:via:cliproxy:a2",
  provider: "google-antigravity",
  source: "profile",
  customName: "D1",
  uses: { arc: { allowed: false, default: "off" } },
};

describe("Use in Arc across pickers, routing, lists, pools, tiles, and harnesses", () => {
  it("hides not_used_in_arc models from the chat picker and formats ignored models without 'Switched off:'", () => {
    const families = buildPickerFamilies({
      models: [ACTIVE_CLAUDE_MODEL, OFF_IN_ARC_MODEL],
      providerOrder: [],
      accountKindOf: () => "subscription",
      isSubscriptionProvider: () => true,
    });
    expect(families.map((f) => f.id)).toEqual(["anthropic"]);

    const ignoredModel: ModelChoice = {
      ...ACTIVE_CLAUDE_MODEL,
      id: "claude-haiku-4-5",
      name: "Claude Haiku 4.5",
      verdict: {
        pickable: true,
        enabled: false,
        automatic: false,
        canBill: false,
        billingPhrase: "in_your_plan",
        reason: "model_ignored",
        explanation: "You've ignored Claude Haiku 4.5",
      },
    };
    const facts = modelRowFacts(ignoredModel, {
      effectiveModel: null,
      activeModel: null,
      routingModel: null,
      currentRow: null,
      now: Date.now(),
    });
    expect(facts.switchedOffReason).toBe("You've ignored Claude Haiku 4.5");
  });

  it("hides not_used_in_arc models in ModelPickerModal and shows the all-off empty state with Open Accounts", () => {
    render(
      <MemoryRouter>
        <GatewayContext.Provider value={MOCK_GW}>
          <ModelPickerModal
            models={[OFF_IN_ARC_MODEL]}
            connectedProviders={[OFF_PROVIDER_META]}
            currentModel={undefined}
            onSelect={() => {}}
            onClose={() => {}}
          />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );

    const empty = document.querySelector("[data-empty-all-off-in-arc]") as HTMLElement;
    expect(empty).toBeTruthy();
    expect(empty.textContent).toContain("No models you can pick: every account is off in Arc");
    expect(screen.getByRole("link", { name: "Open Accounts" }).getAttribute("href")).toBe("/admin/accounts");
  });

  it("greys not_used_in_arc rows in ModelRoutingEditor with 'Not used in Arc' and 'Open account'", () => {
    render(
      <MemoryRouter>
        <GatewayContext.Provider value={MOCK_GW}>
          <ModelRoutingEditor
            modelList={["google-antigravity/gemini-3-pro@google-antigravity:via:cliproxy:a2"]}
            onChange={() => {}}
            connectedModels={[OFF_IN_ARC_MODEL]}
            connectedProviders={[OFF_PROVIDER_META]}
            chainKind="rule"
          />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );

    expect(document.querySelector("[data-not-used-in-arc]")?.textContent).toBe("Not used in Arc");
    const openLink = document.querySelector("[data-open-account-link]") as HTMLAnchorElement;
    expect(openLink?.textContent).toBe("Open account");
    expect(openLink?.getAttribute("href")).toContain("/admin/accounts?account=");
  });

  it("greys off-in-Arc groups in AlsoUsedAutomatically and disables their switch", () => {
    render(
      <MemoryRouter>
        <AlsoUsedAutomatically
          models={[OFF_IN_ARC_MODEL as ChatModelRow, ACTIVE_CLAUDE_MODEL as ChatModelRow]}
          accounts={[OFF_PROVIDER_META, { id: "anthropic:d1", provider: "anthropic", source: "profile" }]}
          defaultOrderKeys={new Set()}
          switches={{ allowed: new Set(), blocked: new Set() }}
          onSetSwitch={async () => true}
          onSetAccountChat={async () => true}
        />
      </MemoryRouter>,
    );

    const group = document.querySelector('[data-chat-group="google-antigravity"]') as HTMLElement;
    expect(group.hasAttribute("data-not-used-in-arc")).toBe(true);
    expect(group.textContent).toContain("Not used in Arc");
    expect(group.querySelector("[data-open-account-link]")?.textContent).toBe("Open account");
    const sw = group.querySelector('button[role="switch"]') as HTMLButtonElement;
    expect(sw.disabled).toBe(true);
  });

  it("explains not_used_in_arc drops in buildWhatDecidesTrace naming the account", () => {
    const trace = buildWhatDecidesTrace({
      route: {
        primary: { provider: "anthropic", model: "claude-sonnet-4-6" },
        fallbacks: [],
        source: "default",
        dropped: [
          {
            ref: "google-antigravity/gemini-3-pro@google-antigravity:via:cliproxy:a2",
            reason: "not_used_in_arc",
          },
        ],
      },
      table: {},
      pools: [],
      connectedModels: [ACTIVE_CLAUDE_MODEL, OFF_IN_ARC_MODEL],
      connectedProviders: [OFF_PROVIDER_META],
      unavailable: [],
    });

    expect(trace.skipped).toHaveLength(1);
    expect(trace.skipped[0].reason).toBe("skipped: D1 · via CLIProxyAPI: not used in Arc (switched off in its account window)");
  });

  it("drops not-used-in-arc rows from Other Uses lists and reports not-used-in-arc on header tiles and harnesses", () => {
    expect(
      hasAccount({
        key: "google-antigravity/gemini-3-pro",
        provider: "google-antigravity",
        name: "Gemini 3 Pro",
        usable: false,
        reason: "not-used-in-arc",
        placed: false,
      }),
    ).toBe(false);
    expect(
      hasAccount({
        key: "google-antigravity/gemini-3-pro",
        provider: "google-antigravity",
        name: "Gemini 3 Pro",
        usable: false,
        verdict: {
          pickable: false,
          enabled: false,
          automatic: false,
          canBill: false,
          billingPhrase: "in_your_plan",
          reason: "not_used_in_arc",
          explanation: "Not used in Arc",
        },
        placed: false,
      }),
    ).toBe(false);

    expect(
      headerChipTileState(
        {
          key: "google-antigravity:via:cliproxy:a2",
          providerId: "google-antigravity",
          profileId: "google-antigravity:via:cliproxy:a2",
          label: "D1",
          account: {
            provider: "google-antigravity",
            uses: { arc: { allowed: false, default: "off" } },
          },
        } as never,
        null,
      ),
    ).toEqual({ kind: "not-used-in-arc" });

    expect(
      standingOf({ state: "ready", reason: "not_used_in_arc" }, Date.now()),
    ).toBe("not-used-in-arc");
    expect(standingOf({ state: "not-used-in-arc" }, Date.now())).toBe("not-used-in-arc");
  });

  it("shows account standing badges before billing chips in PoolAddAccountControl", () => {
    render(
      <MemoryRouter>
        <PoolAddAccountControl
          poolName="Studio"
          multiPool
          availableToAdd={[
            {
              id: "google-antigravity:via:cliproxy:a2",
              name: "D1 (Antigravity)",
              logoId: "google-antigravity",
              tag: "Antigravity · via CLIProxyAPI",
              billing: "in_your_plan",
              status: { notUsedInArc: true, nowMs: Date.now() },
            },
            {
              id: "anthropic:d1",
              name: "D1 (Claude)",
              logoId: "anthropic",
              tag: "Claude · Direct",
              billing: "in_your_plan",
              status: { onlyWhenPicked: true, nowMs: Date.now() },
            },
          ]}
          onAddExisting={() => {}}
          onConnectNew={() => {}}
        />
      </MemoryRouter>,
    );

    fireEvent.click(document.querySelector("[data-pool-add-account]")!);
    const list = document.querySelector("[data-pool-add-accounts-list]") as HTMLElement;
    expect(list.textContent).toContain("D1 (Antigravity)");
    expect(list.textContent).toContain("Not used in Arc");
    expect(list.textContent).toContain("D1 (Claude)");
    expect(list.textContent).toContain("Only when picked");
  });
});
