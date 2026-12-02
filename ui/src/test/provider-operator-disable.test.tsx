/** @vitest-environment jsdom */

/**
 * The per-account operator disable on the providers surface (canon
 * availability, rulings 19/21). The account row is where "I turned this off"
 * has to stay distinguishable from "this broke" -- so these cover the
 * derivation rule that keeps a lapsed disable from lying, the wire shape of
 * permanent-vs-timed, and the precedence that stops two states claiming the
 * same row.
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

const HOUR_MS = 60 * 60_000;

const state = vi.hoisted(() => {
  const request = vi.fn();
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  return {
    request,
    listeners,
    cooldowns: {} as Record<string, { profileId: string; provider: string; label: string; reason: string; until: number }>,
    disabled: undefined as { until: number | null; setAt: number; note?: string } | undefined,
    providerOff: false,
    accountLabels: [] as string[],
    gateway: {
      status: "connected",
      request,
      on: vi.fn((event: string, listener: (payload: unknown) => void) => {
        const eventListeners = listeners.get(event) ?? new Set();
        eventListeners.add(listener);
        listeners.set(event, eventListeners);
        return () => eventListeners.delete(listener);
      }),
    },
    routing: {
      getTable: vi.fn(async () => ({ providerOrder: [] })),
      setTable: vi.fn(async () => undefined),
    },
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));

vi.mock("@/gateway/routing", () => ({
  useRoutingApi: () => state.routing,
}));

vi.mock("@/gateway/providerUsage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/providerUsage")>()),
  invalidateProviderUsage: vi.fn(),
  clearAccountCooldown: vi.fn(async () => undefined),
}));

vi.mock("@/gateway/jobsApi", () => ({
  useProviderCooldowns: () => state.cooldowns,
  useProviderHealth: () => ({ data: { updatedAt: Date.now(), issues: [] }, loading: false }),
  useProviderUsage: () => ({ data: { updatedAt: Date.now(), providers: [] }, loading: false }),
}));

vi.mock("@/site-assist/schema", () => ({ defineAssist: (definition: unknown) => definition }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({
  ASSIST_PILL_CLASS: "",
  AssistPromptButton: () => null,
}));

vi.mock("@/components/setup/ProviderSetupScreen", () => ({
  ProviderSetupScreen: () => null,
}));
vi.mock("@/components/ProviderLogo", () => ({
  ProviderLogo: ({ name }: { name: string }) => <span>{name} logo</span>,
}));
vi.mock("@/components/ProviderDetailModal", async () => {
  const { AccountActionBar } = await import("@/components/provider-detail/AccountActionBar");
  return {
    ProviderDetailModal: ({ actions }: { actions?: Parameters<typeof AccountActionBar>[0]["actions"] }) =>
      actions ? <div data-test-modal><AccountActionBar actions={actions} /></div> : null,
  };
});
vi.mock("@/components/ModelPickerModal", () => ({
  isModelFresh: () => true,
  modelVersion: () => 1,
}));

// Flattened: the duration menu's items are in the document as soon as its
// trigger renders, so a click on one exercises the same handler the real
// popover would.
vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import { ProvidersSection } from "@/components/settings/ProvidersSection";
import { GROUP_SWITCHED_OFF_ROW_CLASSES } from "@/lib/modelAvailability";

const PROFILE_ID = "openai-codex:default";

describe("providers: the operator disable on an account row", () => {
  beforeEach(() => {
    state.request.mockReset();
    state.listeners.clear();
    state.cooldowns = {};
    state.disabled = undefined;
    state.providerOff = false;
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [
              {
                id: PROFILE_ID,
                provider: "openai-codex",
                source: "profile",
                type: "oauth",
                ...(state.disabled ? { disabled: state.disabled } : {}),
              },
            ],
          },
        };
      }
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      if (method === "routing.flagships") return { ok: true, payload: { flagships: {} } };
      if (method === "providers.setAccountDisabled") {
        return { ok: true, payload: { ok: true, profileId: PROFILE_ID, until: null } };
      }
      if (method === "providers.clearAccountDisabled") {
        return { ok: true, payload: { ok: true, profileId: PROFILE_ID, cleared: true } };
      }
      return { ok: true, payload: {} };
    });
  });

  it("shows when a timed disable ends, and hides the turn-off control while it stands", async () => {
    state.disabled = { until: Date.now() + 2 * HOUR_MS, setAt: Date.now() };

    render(<ProvidersSection />);

    expect(await screen.findByText(/^Off until \d/)).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: /: details$/ }));
    expect(
      screen.getByRole("button", { name: "Turn back on" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Turn off" }),
    ).not.toBeInTheDocument();
  });

  it("says a permanent disable lasts until you turn it back on, never a date", async () => {
    state.disabled = { until: null, setAt: Date.now() };

    render(<ProvidersSection />);

    expect(await screen.findByText("Off")).toBeInTheDocument();
    expect(screen.queryByText(/^Off until /)).not.toBeInTheDocument();
  });

  // The store is never swept, so onboard.status keeps serving a lapsed entry.
  // A row that trusted it would still read "Off until 14:00" at half past --
  // the precise surface lie this control exists to avoid.
  it("treats a disable whose time has passed as not disabled", async () => {
    state.disabled = { until: Date.now() - 60_000, setAt: Date.now() - HOUR_MS };

    render(<ProvidersSection />);

    expect(screen.queryByText(/^Off/)).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: /: details$/ }));
    expect(await screen.findByRole("button", { name: "Test" })).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Turn off" }),
    ).toBeInTheDocument();
  });

  it("sends the chosen duration in milliseconds", async () => {
    render(<ProvidersSection />);

    fireEvent.click(await screen.findByRole("button", { name: /: details$/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Turn off" }));
    fireEvent.click(await screen.findByRole("button", { name: "For 2 hours" }));

    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("providers.setAccountDisabled", {
        profileId: PROFILE_ID,
        durationMs: 2 * HOUR_MS,
      });
    });
  });

  // "Permanent" is the ABSENT duration on the wire. The params schema forbids
  // unknown properties, so sending `durationMs: undefined` is not the same
  // thing as omitting it.
  it("omits the duration entirely for a permanent disable", async () => {
    render(<ProvidersSection />);

    fireEvent.click(await screen.findByRole("button", { name: /: details$/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Turn off" }));
    fireEvent.click(await screen.findByRole("button", { name: "Until I turn it back on" }));

    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("providers.setAccountDisabled", {
        profileId: PROFILE_ID,
      });
    });
  });

  it("turns the account back on in one click", async () => {
    state.disabled = { until: null, setAt: Date.now() };

    render(<ProvidersSection />);

    fireEvent.click(await screen.findByRole("button", { name: /: details$/ }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Turn back on" }),
    );

    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("providers.clearAccountDisabled", {
        profileId: PROFILE_ID,
      });
    });
    await waitFor(() => {
      expect(screen.queryByText("Off")).not.toBeInTheDocument();
    });
  });

  // Operator intent outranks the failure bookkeeping for what the row REPORTS.
  // Both tags at once would offer two answers to "why is nothing running here".
  it("reports your own reason, not a cooldown, when both apply", async () => {
    state.disabled = { until: null, setAt: Date.now() };
    state.cooldowns = {
      [PROFILE_ID]: {
        profileId: PROFILE_ID,
        provider: "openai-codex",
        label: "default",
        reason: "rate-limit",
        until: Date.now() + HOUR_MS,
      },
    };

    render(<ProvidersSection />);

    expect(await screen.findByText("Off")).toBeInTheDocument();
    expect(screen.queryByText(/^Cooling/)).not.toBeInTheDocument();
  });
});

/**
 * The PROVIDER-level switch (operator: "a provider level switch ... make it a
 * switch?"), first UI caller of providers.setEnabled — which existed RPC-only,
 * which is why the operator had never seen such a control.
 *
 * It ships in the same increment as #488's admission gate, by operator ruling: until that lands,
 * routing honours the bit but explicit and pinned dispatch does not, so a
 * control saying "Off" would claim what the system contradicts. These pin the
 * shipped behaviour — plain "Off", because with the gate it is simply true.
 */
describe("providers: the provider-level switch", () => {
  const SECOND_ID = "openai-codex:work";

  function accountRows() {
    return state.accountLabels.map((label, index) => ({
      id: label,
      provider: "openai-codex",
      source: "profile",
      type: "oauth",
      // The #488 projection: computed runtime-side through the canon
      // derivation, present on every row, consumed as-is by the UI.
      providerSwitchedOff: state.providerOff,
      // Only the FIRST account carries a disable, so a test can tell an
      // account-level tag apart from the group-level one.
      ...(state.disabled && index === 0 ? { disabled: state.disabled } : {}),
    }));
  }

  beforeEach(() => {
    state.request.mockReset();
    state.listeners.clear();
    state.cooldowns = {};
    state.disabled = undefined;
    state.providerOff = false;
    state.accountLabels = [PROFILE_ID];
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return { ok: true, payload: { providers: accountRows() } };
      }
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      if (method === "routing.flagships") return { ok: true, payload: { flagships: {} } };
      if (method === "providers.setEnabled") return { ok: true, payload: { ok: true } };
      return { ok: true, payload: {} };
    });
  });

  it("stays hidden for a single-account provider — the account control already is the off switch", async () => {
    state.accountLabels = [PROFILE_ID];
    render(<ProvidersSection />);
    await screen.findAllByText(/ChatGPT/);
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
  });

  it("APPEARS for a single-account provider that is already off — the recovery guarantee", async () => {
    // The state is reachable without this UI (RPC or CLI), and a provider can
    // drop to one account while off. Without this branch that state would be
    // unrecoverable from the interface that created it.
    // An account alone in its type has no group header to carry the switch, so the way back is a button on the row.
    state.accountLabels = [PROFILE_ID];
    state.providerOff = true;

    render(<ProvidersSection />);

    const switchOn = await screen.findByRole("button", { name: /^Switch ChatGPT on$/ });
    expect(switchOn).not.toBeDisabled();
    fireEvent.click(switchOn);
    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("providers.setEnabled", { id: "openai-codex", enabled: true });
    });
  });

  it("appears once for a multi-account provider, above its cards", async () => {
    state.accountLabels = [PROFILE_ID, SECOND_ID];
    render(<ProvidersSection />);

    await screen.findAllByText(/ChatGPT/);
    // One switch for the GROUP, not one per account.
    expect(screen.getAllByRole("switch")).toHaveLength(1);
  });

  it("writes the operator's intent through providers.setEnabled", async () => {
    state.accountLabels = [PROFILE_ID, SECOND_ID];
    render(<ProvidersSection />);

    fireEvent.click(await screen.findByRole("switch"));

    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("providers.setEnabled", {
        id: "openai-codex",
        enabled: false,
      });
    });
    // Optimistic, so the label does not lag a round trip.
    expect(await screen.findByText("Off")).toBeInTheDocument();
  });

  it("says Off once at the group, and takes the account tags down (operator ruling)", async () => {
    state.accountLabels = [PROFILE_ID, SECOND_ID];
    state.providerOff = true;
    // An account carrying its OWN disable as well: the operator ruled the
    // per-row tags come down while the whole provider is off, so the group
    // states it once rather than repeating it on every row.
    state.disabled = { until: null, setAt: Date.now() };

    render(<ProvidersSection />);

    expect(await screen.findAllByText("Off")).toHaveLength(1);
  });

  it("gives the group label the same weight as an account row's", async () => {
    state.accountLabels = [PROFILE_ID, SECOND_ID];
    state.providerOff = true;

    render(<ProvidersSection />);

    // Operator: "use the 'off' you use for the provider account rows" -- the
    // solid intent chip, not a quieter text-only cousin.
    const label = await screen.findByText("Off");
    const chip = label.closest("span");
    expect(chip?.className).toContain("bg-destructive");
    expect(chip?.className).toContain("text-destructive-foreground");
  });

  it("restores an account's own tag when the provider comes back on", async () => {
    // The suppression is presentational only: the account disable is untouched
    // underneath, so nothing is silently forgotten when the group returns.
    state.accountLabels = [PROFILE_ID, SECOND_ID];
    state.providerOff = false;
    state.disabled = { until: null, setAt: Date.now() };

    render(<ProvidersSection />);

    expect(await screen.findByText("Off")).toBeInTheDocument();
    expect(screen.queryByRole("switch")).toBeInTheDocument();
  });

  it("greys the group with muted tokens, never opacity, and blocks nothing", async () => {
    state.accountLabels = [PROFILE_ID, SECOND_ID];
    state.providerOff = true;

    render(<ProvidersSection />);
    await screen.findByRole("switch");

    // The account rows, not the placeholder of an empty list.
    const cards = document.querySelectorAll("div[role='listitem'][data-reorder-item]");
    expect(cards.length).toBeGreaterThan(0);
    for (const card of Array.from(cards)) {
      // Asserted against the exported constant, not its literal value: a
      // switched-off GROUP wears the heavier of the two weights, and pinning
      // the class string here would just have to be chased again the next time
      // the palette moves.
      for (const cls of GROUP_SWITCHED_OFF_ROW_CLASSES.split(" ")) {
        expect(card.className).toContain(cls);
      }
      // Opacity would cascade and wash out the state labels inside.
      expect(card.className).not.toContain("opacity-");
    }
    // Grey informs; the control that undoes the state stays live.
    expect(screen.getByRole("switch")).not.toBeDisabled();
  });

  it("treats a provider with no store row as ON — absence is not off", async () => {
    // The store is not an allowlist: a config-only instance has no rows, and
    // reading absence as off would show every provider switched off.
    state.accountLabels = [PROFILE_ID, SECOND_ID];
    state.providerOff = false;
    render(<ProvidersSection />);

    await screen.findByRole("switch");
    expect(screen.queryByText("Off")).not.toBeInTheDocument();
  });

  it("consumes the projection as given, without re-deriving it", async () => {
    // My earlier local read matched ids by a plain lowercase compare and would
    // have shown an ALIASED switched-off provider as on. The runtime now
    // normalises once (kimi-code -> kimi) and the UI consumes the answer.
    state.accountLabels = [PROFILE_ID, SECOND_ID];
    state.providerOff = true; // alias-normalised runtime-side now
    render(<ProvidersSection />);
    expect(await screen.findByText("Off")).toBeInTheDocument();
  });
});

describe("providers: the busy tag carries weight (operator ruling)", () => {
  beforeEach(() => {
    state.request.mockReset();
    state.listeners.clear();
    state.cooldowns = {};
    state.disabled = undefined;
    state.providerOff = false;
    state.accountLabels = [PROFILE_ID];
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [
              {
                id: PROFILE_ID,
                provider: "openai-codex",
                source: "profile",
                type: "oauth",
                providerSwitchedOff: false,
                ...(state.disabled ? { disabled: state.disabled } : {}),
              },
            ],
          },
        };
      }
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      if (method === "routing.flagships") return { ok: true, payload: { flagships: {} } };
      return { ok: true, payload: {} };
    });
  });

  it("renders a cooling account as a solid red label, not a quiet tint", async () => {
    // Operator: the tinted amber chip was "too small ... should be a decent
    // red label with white writing". This deliberately overrides the
    // red-means-your-choice rule; the snowflake and the wording keep the two
    // apart instead of the hue.
    state.cooldowns = {
      [PROFILE_ID]: {
        profileId: PROFILE_ID,
        provider: "openai-codex",
        label: "default",
        reason: "rate_limit",
        until: Date.now() + 5 * 60_000,
      },
    };

    render(<ProvidersSection />);

    // The text sits in an inner span; `closest` would match that same node,
    // so walk up to the tag wrapper that actually carries the colour.
    const tag = await screen.findByText(/^Cooling/);
    const wrapper = tag.parentElement;
    expect(wrapper?.className).toContain("bg-destructive");
    expect(wrapper?.className).toContain("text-destructive-foreground");
  });

  // The clock is frozen, at a local hour, because when the account is back
  // reads differently by time of day: five hours from the morning is "in 5
  // hours", five hours from the evening is tomorrow at a time. Left on the real
  // clock this case failed from 19:00 local ("Back tomorrow at 2:02 AM").
  it.each([
    { at: "in the morning", hour: 9, said: /^Weekly usage limit reached\. Back in 5 hours\.$/ },
    { at: "in the evening", hour: 21, said: /^Weekly usage limit reached\. Back tomorrow at 0?2:00(\s?AM)?\.$/ },
  ])(
    "says why an account is cooling in plain words, on the tag and in the menu, never as the runtime's code ($at)",
    async ({ hour, said }) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      vi.setSystemTime(new Date(2026, 10, 18, hour, 0, 0));
      state.cooldowns = {
        [PROFILE_ID]: {
          profileId: PROFILE_ID,
          provider: "openai-codex",
          label: "default",
          reason: "weekly-limit",
          until: Date.now() + 5 * HOUR_MS,
        },
      };

      render(<ProvidersSection />);

      const tag = (await screen.findByText(/^Cooling/)).parentElement as HTMLElement;
      fireEvent.click(await screen.findByRole("button", { name: /: details$/ }));
      const clear = await screen.findByRole("button", { name: "Clear cooldown" });
      const sentence = clear.getAttribute("title") ?? "";
      expect(sentence).toMatch(said);
      expect(tag.getAttribute("title")).toBe(`${sentence} Routing is skipping this account.`);
      expect(document.body.innerHTML).not.toContain("weekly-limit");
      expect(document.body.innerHTML).not.toContain("Rate-limited");
    },
  );

  it("leaves the operator's own Off tag exactly as it was", async () => {
    state.disabled = { until: null, setAt: Date.now() };

    render(<ProvidersSection />);

    const off = await screen.findByText("Off");
    expect(off.parentElement?.className).toContain("bg-destructive");
  });
});
