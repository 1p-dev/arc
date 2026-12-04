/** @vitest-environment jsdom */

/**
 * How an account row REPORTS a failure. Three separate things had gone wrong
 * at once and read as one mess -- the title said twice, the human sentence in
 * small red, and the raw provider string stacked under it as a third red line
 * -- so these pin each half of the fix, including the condition that lets the
 * title be dropped at all.
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const PROFILE_ID = "openai-codex:default";
const DETAIL = "injected fault fault-7: overloaded on account:openai-codex:5eed0005";

type Issue = {
  profileId: string;
  provider: string;
  reason: string;
  severity: string;
  title: string;
  message: string;
  action: string;
  actionLabel: string;
  attention: boolean;
  detail?: string;
};

const state = vi.hoisted(() => {
  const request = vi.fn();
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  return {
    request,
    listeners,
    issues: [] as unknown[],
    cooldowns: {} as Record<
      string,
      { profileId: string; provider: string; label: string; reason: string; until: number }
    >,
    probeIssue: undefined as Record<string, unknown> | undefined,
    /** Standing operator disable on the account row, as onboard.status sends it. */
    rowDisabled: undefined as { until: number | null; setAt: number } | undefined,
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
  useProviderHealth: () => ({
    data: { updatedAt: Date.now(), issues: state.issues },
    loading: false,
  }),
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

vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import {
  ProvidersSection,
  TEST_RESULT_LINE_CLASSES,
} from "@/components/settings/ProvidersSection";

function busyIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    profileId: PROFILE_ID,
    provider: "openai-codex",
    reason: "overloaded",
    severity: "error",
    title: "ChatGPT is busy",
    message: "The provider is temporarily overloaded. Retry shortly.",
    action: "retry",
    actionLabel: "Retry",
    attention: true,
    ...overrides,
  };
}

/** Run a Test and wait for the failure block to settle. */
async function runFailingTest(): Promise<void> {
  fireEvent.click(await screen.findByRole("button", { name: /: details$/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Test" }));
  await waitFor(() => {
    expect(
      screen.getByText("The provider is temporarily overloaded. Retry shortly."),
    ).toBeInTheDocument();
  });
}

describe("providers: a failing account says it once", () => {
  beforeEach(() => {
    state.request.mockReset();
    state.listeners.clear();
    state.issues = [];
    state.cooldowns = {};
    state.probeIssue = {
      reason: "overloaded",
      severity: "error",
      title: "ChatGPT is busy",
      message: "The provider is temporarily overloaded. Retry shortly.",
      action: "retry",
      actionLabel: "Retry",
      attention: true,
      detail: DETAIL,
    };
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [
              { id: PROFILE_ID, provider: "openai-codex", source: "profile", type: "oauth" },
            ],
          },
        };
      }
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      if (method === "routing.flagships") return { ok: true, payload: { flagships: {} } };
      if (method === "providers.testAccount") {
        // A chat test that failed: the runtime presents the failure as an issue.
        return {
          ok: true,
          payload: {
            result: {
              ok: false,
              provider: "openai-codex",
              account: PROFILE_ID,
              via: "chat",
              method: "Sent a one-line chat to openai-codex/gpt-test",
              latencyMs: 40,
              reason: "rate_limit",
              message: "probe failed",
              issue: state.probeIssue,
            },
          },
        };
      }
      return { ok: true, payload: {} };
    });
  });

  // The screenshot that started this: the red tag on the row said "ChatGPT is
  // busy" and the block under it opened with the same three words in a second
  // red. Neither line told the operator anything the other had not.
  it("drops the failure title when the row above is already carrying it", async () => {
    state.issues = [busyIssue()];

    render(<ProvidersSection />);
    await runFailingTest();

    expect(screen.getAllByText("ChatGPT is busy")).toHaveLength(1);
  });

  // ...but the drop is conditional, and the condition has two sides. With
  // nothing above naming the failure, the title IS the name and has to stay.
  it("keeps the title when nothing above is saying it", async () => {
    render(<ProvidersSection />);
    await runFailingTest();

    expect(screen.getByText("ChatGPT is busy")).toBeInTheDocument();
  });

  // The sentence a human reads goes in body text. Red at 11px was the part
  // that would not read, and the cross beside it has already said "failed".
  it("puts the human message in muted body text, not red", async () => {
    state.issues = [busyIssue()];

    render(<ProvidersSection />);
    await runFailingTest();

    const message = screen.getByText("The provider is temporarily overloaded. Retry shortly.");
    const line = message.closest("span");
    expect(line?.className).toContain("text-muted-foreground");
    expect(line?.className).not.toContain("text-destructive");
    expect(line?.className).not.toContain("text-[11px]");
  });

  // The machine string is what a support thread needs and what the page does
  // not: folded away, and never a third red line when opened.
  it("folds the raw provider string away until it is asked for", async () => {
    render(<ProvidersSection />);
    await runFailingTest();

    expect(screen.queryByText(DETAIL)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Details" }));

    const detail = screen.getByText(DETAIL);
    expect(detail.className).toContain("text-muted-foreground");
    expect(detail.className).not.toContain("text-destructive");

    fireEvent.click(screen.getByRole("button", { name: "Hide details" }));
    expect(screen.queryByText(DETAIL)).not.toBeInTheDocument();
  });

  // A success and a failure are the same kind of statement in the same place,
  // so they are one typography with the colour varying. Both assert the SHARED
  // constant: change it and these move together, or they say so.
  it("gives the failure line and the success line one typography", async () => {
    render(<ProvidersSection />);
    await runFailingTest();

    const failure = screen.getByText("The provider is temporarily overloaded. Retry shortly.");
    expect(failure.closest("span")?.className).toContain(TEST_RESULT_LINE_CLASSES);
  });

  it("uses that same typography for a passing test", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [
              { id: PROFILE_ID, provider: "openai-codex", source: "profile", type: "oauth" },
            ],
          },
        };
      }
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      if (method === "routing.flagships") return { ok: true, payload: { flagships: {} } };
      if (method === "providers.testAccount") {
        return {
          ok: true,
          payload: {
            result: {
              ok: true,
              provider: "openai-codex",
              account: PROFILE_ID,
              via: "chat",
              method: "Sent a one-line chat to openai-codex/gpt-test",
              model: "openai-codex/gpt-test",
              latencyMs: 42,
            },
          },
        };
      }
      return { ok: true, payload: {} };
    });

    render(<ProvidersSection />);
    fireEvent.click(await screen.findByRole("button", { name: /: details$/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Test" }));

    const ok = await screen.findByText(/openai-codex\/gpt-test/);
    expect(ok.className).toContain(TEST_RESULT_LINE_CLASSES);
  });

  it("offers no expander when there is no raw string to show", async () => {
    state.probeIssue = { ...(state.probeIssue ?? {}), detail: undefined };

    render(<ProvidersSection />);
    await runFailingTest();

    expect(screen.queryByRole("button", { name: "Details" })).not.toBeInTheDocument();
  });
});

describe("providers: two routes to one rate limit", () => {
  beforeEach(() => {
    state.request.mockReset();
    state.listeners.clear();
    state.issues = [];
    state.cooldowns = {};
    state.rowDisabled = undefined;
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
                ...(state.rowDisabled ? { disabled: state.rowDisabled } : {}),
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

  // Reported: both ChatGPT accounts switched off, both still wearing a
  // red "usage limit reached" badge. Operator intent outranks failure
  // bookkeeping for what a row REPORTS, and a limit it hit before being turned
  // off is stale the moment it stops serving -- showing both invites the
  // reading that the switch did not take.
  it("says only that the account is off, not what it hit before", async () => {
    state.issues = [busyIssue({ reason: "rate_limit", title: "ChatGPT usage limit reached" })];
    state.rowDisabled = { until: null, setAt: 1 };

    render(<ProvidersSection />);

    expect(await screen.findByText("Off")).toBeInTheDocument();
    expect(screen.queryByText("ChatGPT usage limit reached")).not.toBeInTheDocument();
  });

  it("shows the limit again once the account is switched back on", async () => {
    state.issues = [busyIssue({ reason: "rate_limit", title: "ChatGPT usage limit reached" })];

    render(<ProvidersSection />);

    expect(await screen.findByText("ChatGPT usage limit reached")).toBeInTheDocument();
  });

  // providers.health reports a rate limit with no `until`; cooldowns.list
  // carries the row that knows one. Both at once put the same state on the row
  // twice, once unable to answer "for how long". The one with the time wins.
  it("lets the cooldown tag speak, since it is the one that knows the time", async () => {
    state.issues = [busyIssue({ reason: "rate_limit", title: "ChatGPT usage limit reached" })];
    state.cooldowns = {
      [PROFILE_ID]: {
        profileId: PROFILE_ID,
        provider: "openai-codex",
        label: "default",
        reason: "rate-limit",
        until: Date.now() + 9 * 60_000,
      },
    };

    render(<ProvidersSection />);

    expect(await screen.findByText("Cooling 9m")).toBeInTheDocument();
    expect(screen.queryByText("ChatGPT usage limit reached")).not.toBeInTheDocument();
  });

  // Suppression is scoped to what the cooldown actually covers. A billing
  // problem alongside a cooldown is a second, independent fact.
  it("still says an unrelated issue that the cooldown does not cover", async () => {
    state.issues = [
      busyIssue({ reason: "billing", title: "ChatGPT needs credit", message: "Add credit." }),
    ];
    state.cooldowns = {
      [PROFILE_ID]: {
        profileId: PROFILE_ID,
        provider: "openai-codex",
        label: "default",
        reason: "rate-limit",
        until: Date.now() + 9 * 60_000,
      },
    };

    render(<ProvidersSection />);

    expect(await screen.findByText("ChatGPT needs credit")).toBeInTheDocument();
    expect(screen.getByText("Cooling 9m")).toBeInTheDocument();
  });

  // Without a cooldown row there is no better answer available, so the issue
  // tag is the row's only statement and must not be suppressed.
  it("keeps the issue tag when no cooldown row exists", async () => {
    state.issues = [busyIssue({ reason: "rate_limit", title: "ChatGPT usage limit reached" })];

    render(<ProvidersSection />);

    expect(await screen.findByText("ChatGPT usage limit reached")).toBeInTheDocument();
  });
});
