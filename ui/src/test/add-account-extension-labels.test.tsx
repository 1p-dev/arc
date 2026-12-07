/** @vitest-environment jsdom */

import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cardOf, hasCard, renderAddAccount } from "@/test/helpers/add-account";

/**
 * Extension-supplied provider labels and descriptions in Add an account
 * (T-f3fa8afeb09a): chooser cards and the connect dialog title take the
 * provider's label (and description when given) from `providers.available`
 * when an extension supplies it (`fromExtension: true`), and fall back to the
 * hand-written names otherwise so stock installs look unchanged.
 */

const mocks = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: mocks.request, httpBaseUrl: "https://gateway.example.test", token: "test-token" }),
  useGatewayStatus: () => ({ status: "connected" }),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: true,
    ready: true,
    allProjects: false,
    scope: { kind: "project", projectId: "test-project" },
    scopeProjectId: "test-project",
    requireProjectId: () => "test-project",
    lastProjectId: "test-project",
    selectedProjectId: "test-project",
  }),
}));

const key = (serves: string[], phrase = "pay_per_use") => ({ key: { serves, phrase } });

const STOCK_ROWS: Array<Record<string, unknown>> = [
  {
    id: "openai-codex",
    label: "OpenAI Codex",
    newAccount: { signIn: { serves: ["chat", "image-generation"], phrase: "in_your_plan" } },
  },
  {
    id: "anthropic",
    label: "Anthropic",
    newAccount: { ...key(["chat"]), signIn: { serves: ["chat"], phrase: "in_your_plan" } },
  },
  {
    id: "openai",
    label: "OpenAI",
    newAccount: key(["chat"]),
  },
  {
    id: "elevenlabs",
    label: "ElevenLabs",
    card: {
      auth: "api_key",
      description: "Voices for spoken replies and calls",
      keyPlaceholder: "sk_...",
      keyHelp: { url: "https://elevenlabs.invalid/keys", linkText: "Create an ElevenLabs key" },
    },
    newAccount: key(["spoken-replies"]),
  },
];

let currentRows: Array<Record<string, unknown>> = STOCK_ROWS;

beforeEach(() => {
  window.localStorage.clear();
  currentRows = STOCK_ROWS;
  mocks.request.mockReset();
  mocks.request.mockImplementation(async (method: string) => {
    switch (method) {
      case "providers.available":
        return { ok: true, payload: { providers: currentRows } };
      case "onboard.status":
        return { ok: true, payload: { providers: [] } };
      case "onboard.oauth.start":
        return {
          ok: true,
          payload: {
            authUrl: "https://swap-demo.invalid/codex/authorize?pack=ops-untangle-swap-demo",
            sessionId: "s-swap",
            flowType: "code",
          },
        };
      default:
        return { ok: false, error: { message: `unexpected ${method}` } };
    }
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("chooser cards and connect dialog provider labels", () => {
  it("keeps hand-written names and descriptions on stock installs when no extension replaces a provider", async () => {
    renderAddAccount();
    await waitFor(() => expect(hasCard("elevenlabs")).toBe(true));

    expect(cardOf("codex")).toHaveTextContent("ChatGPT Subscription");
    expect(cardOf("codex")).toHaveTextContent("ChatGPT Plus/Pro via OpenAI");
    expect(cardOf("claude-code")).toHaveTextContent("Claude Subscription");
    expect(cardOf("anthropic-api")).toHaveTextContent("Anthropic API key");
    expect(cardOf("openai-api")).toHaveTextContent("OpenAI API key");

    fireEvent.click(cardOf("codex"));
    expect(await screen.findByRole("heading", { name: "Connect ChatGPT Subscription" })).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "About ChatGPT Subscription" })).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Sign in with ChatGPT" })).toBeInTheDocument();
  });

  it("uses extension-supplied label on the chooser card, search, connect title, aside, and sign-in button while falling back for description", async () => {
    currentRows = [
      {
        id: "openai-codex",
        label: "Codex (swapped pack)",
        fromExtension: true,
        newAccount: { signIn: { serves: ["chat", "image-generation"], phrase: "in_your_plan" } },
      },
      ...STOCK_ROWS.slice(1),
    ];

    renderAddAccount();
    await waitFor(() => expect(cardOf("codex")).toHaveTextContent("Codex (swapped pack)"));

    // Hand-written description stays as fallback when the extension supplies only a label.
    expect(cardOf("codex")).toHaveTextContent("ChatGPT Plus/Pro via OpenAI");
    // Sibling bundled providers keep their hand-written names.
    expect(cardOf("openai-api")).toHaveTextContent("OpenAI API key");
    expect(cardOf("claude-code")).toHaveTextContent("Claude Subscription");

    // Search matches the extension-supplied label.
    fireEvent.change(screen.getByRole("searchbox", { name: "Search providers" }), { target: { value: "swapped" } });
    await waitFor(() => expect(hasCard("openai-api")).toBe(false));
    expect(hasCard("codex")).toBe(true);

    // Connect dialog title, subtitle, aside, and sign-in button follow the swapped label.
    fireEvent.click(cardOf("codex"));
    expect(await screen.findByRole("heading", { name: "Connect Codex (swapped pack)" })).toBeInTheDocument();
    expect(screen.getByText("ChatGPT Plus/Pro via OpenAI")).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "About Codex (swapped pack)" })).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Sign in with Codex (swapped pack)" })).toBeInTheDocument();
  });

  it("keeps the extension's own connect card copy when an operator-mounted extension declares connectCards", async () => {
    // As `providers.available` answers for the mounted openai-codex extension (its 1p.plugin.json).
    currentRows = [
      {
        id: "openai-codex",
        label: "OpenAI Codex",
        fromExtension: true,
        authKinds: ["oauth"],
        connectCards: [
          {
            cardId: "codex",
            provider: "openai-codex",
            title: "ChatGPT Subscription",
            subtitle: "Sign in with your ChatGPT Plus or Pro account",
            auth: "oauth",
            quickAdd: true,
            quickAddOrder: 2,
            oauthProviderLabel: "ChatGPT",
          },
        ],
        uiMeta: { displayName: "OpenAI Codex", logo: "openai-codex", familyId: "ChatGPT", headerChipMode: "usage" },
        newAccount: { signIn: { serves: ["chat"], phrase: "in_your_plan" } },
      },
      ...STOCK_ROWS.slice(1),
    ];

    renderAddAccount();
    await waitFor(() => expect(hasCard("codex")).toBe(true));
    expect(cardOf("codex")).toHaveTextContent("ChatGPT Subscription");
    expect(cardOf("codex")).toHaveTextContent("Sign in with your ChatGPT Plus or Pro account");
    expect(within(cardOf("codex")).queryByText("OpenAI Codex")).toBeNull();

    fireEvent.click(cardOf("codex"));
    expect(await screen.findByRole("heading", { name: "Connect ChatGPT Subscription" })).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Sign in with ChatGPT" })).toBeInTheDocument();
  });

  it("uses extension-supplied description on both chooser card and connect dialog subtitle, and updates reconnect titles", async () => {
    currentRows = [
      {
        id: "openai-codex",
        label: "Codex (swapped pack)",
        description: "Enterprise Codex OAuth pack",
        fromExtension: true,
        newAccount: { signIn: { serves: ["chat"], phrase: "in_your_plan" } },
      },
      {
        id: "elevenlabs",
        label: "ElevenLabs (internal)",
        description: "Routed through internal voice gateway",
        fromExtension: true,
        card: {
          auth: "api_key",
          description: "Voices for spoken replies and calls",
          keyPlaceholder: "sk_...",
          keyHelp: { url: "https://elevenlabs.invalid/keys", linkText: "Create an ElevenLabs key" },
        },
        newAccount: key(["spoken-replies"]),
      },
    ];

    renderAddAccount();
    await waitFor(() => expect(cardOf("codex")).toHaveTextContent("Enterprise Codex OAuth pack"));
    expect(within(cardOf("codex")).queryByText("ChatGPT Plus/Pro via OpenAI")).toBeNull();
    expect(cardOf("elevenlabs")).toHaveTextContent("ElevenLabs (internal)");
    expect(cardOf("elevenlabs")).toHaveTextContent("Routed through internal voice gateway");

    fireEvent.click(cardOf("codex"));
    expect(await screen.findByRole("heading", { name: "Connect Codex (swapped pack)" })).toBeInTheDocument();
    expect(screen.getByText("Enterprise Codex OAuth pack")).toBeInTheDocument();

    cleanup();
    renderAddAccount({ step: "connect", providerId: "codex", profileId: "openai-codex:default" });
    expect(await screen.findByRole("heading", { name: "Sign in to Codex (swapped pack) again" })).toBeInTheDocument();
    expect(screen.getByText("Enterprise Codex OAuth pack")).toBeInTheDocument();
  });

  it("falls back to hand-written card name when an extension row omits or blanks label", async () => {
    currentRows = [
      {
        id: "openai-codex",
        label: "   ",
        description: "Custom description without label",
        fromExtension: true,
        newAccount: { signIn: { serves: ["chat"], phrase: "in_your_plan" } },
      },
    ];

    renderAddAccount();
    await waitFor(() => expect(cardOf("codex")).toHaveTextContent("Custom description without label"));
    expect(cardOf("codex")).toHaveTextContent("ChatGPT Subscription");
  });
});
