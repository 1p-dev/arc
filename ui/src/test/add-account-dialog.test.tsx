/** @vitest-environment jsdom */

import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cardIds, cardOf, hasCard, renderAddAccount } from "@/test/helpers/add-account";

/**
 * The Add an account dialog (components/add-account/): the chooser with its
 * groups and search, a card's connect step, and the last step, which shows the
 * kind the page it was opened from is about first. Connecting still waits for
 * the data terms tick and holds what can bill (provider-data-terms.test.tsx
 * and add-provider-last-step.test.tsx own those rules); this pins the dialog.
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

/** What `providers.available` says a new account of each provider would serve and how it would bill. */
const ROWS = [
  {
    id: "anthropic",
    label: "Anthropic",
    newAccount: { ...key(["chat", "image-description", "pdf-reading"]), signIn: { serves: ["chat", "image-description"], phrase: "in_your_plan" } },
  },
  {
    id: "openai-codex",
    label: "OpenAI Codex",
    newAccount: { ...key(["chat"]), signIn: { serves: ["chat", "image-generation", "image-description"], phrase: "in_your_plan" } },
  },
  { id: "openai", label: "OpenAI", newAccount: key(["chat", "image-generation", "transcription", "spoken-replies", "embedding"]) },
  { id: "fal", label: "fal", newAccount: key(["image-generation"]) },
  {
    id: "elevenlabs",
    label: "ElevenLabs",
    card: {
      auth: "api_key",
      description: "Voices for spoken replies and calls",
      keyPlaceholder: "sk_...",
      keyHelp: { url: "https://elevenlabs.invalid/keys", linkText: "Create an ElevenLabs key" },
    },
    newAccount: key(["transcription", "spoken-replies", "live-voice"]),
  },
  { id: "custom", label: "Custom", newAccount: key(["chat", "image-generation"]) },
];

let accounts: Array<Record<string, unknown>> = [];

beforeEach(() => {
  window.localStorage.clear();
  accounts = [];
  mocks.request.mockReset();
  mocks.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
    switch (method) {
      case "providers.available":
        return { ok: true, payload: { providers: ROWS } };
      case "onboard.status":
        return { ok: true, payload: { providers: accounts } };
      case "onboard.oauth.start":
        return { ok: true, payload: { authUrl: "https://auth.example.test/sign-in", sessionId: "s1", flowType: "code" } };
      case "providers.usedFor":
        return {
          ok: true,
          payload: {
            ok: true,
            profileId: params.profileId,
            stepOpen: true,
            rows: [
              { kind: "chat", place: "not_routable", routable: false, phrase: "pay_per_use", canBill: true, proposed: "not_routable" },
              { kind: "image-generation", place: "not_routable", routable: false, phrase: "pay_per_use", canBill: true, proposed: "not_routable" },
              { kind: "spoken-replies", place: "not_routable", routable: false, phrase: "pay_per_use", canBill: true, proposed: "routable", held: true },
            ],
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

async function chooser() {
  const dialog = await screen.findByRole("dialog", { name: "Add an account" });
  await waitFor(() => expect(hasCard("elevenlabs")).toBe(true));
  return dialog;
}

const groupTab = (group: string) => document.querySelector(`[data-provider-group="${group}"]`) as HTMLElement;

describe("the chooser", () => {
  it("opens on every provider, the subscriptions that cover chat first, and a group per thing they are for", async () => {
    renderAddAccount();
    await chooser();
    expect(groupTab("all")).toHaveAttribute("aria-selected", "true");
    const recommended = document.querySelector("[data-choice-section='recommended']") as HTMLElement;
    expect(within(recommended).getByRole("heading", { name: "Recommended" })).toBeInTheDocument();
    // Google Antigravity is a plan set up in a chat: it serves no kind of Arc's, but sits with the subscriptions.
    expect([...recommended.querySelectorAll("[data-provider-card]")].map((el) => el.getAttribute("data-provider-card"))).toEqual([
      "codex",
      "claude-code",
      "google-antigravity",
    ]);
    expect(cardOf("codex")).toHaveTextContent("Sign in");
    expect(cardOf("codex").querySelector("[data-billing]")).toHaveAttribute("data-billing", "in_your_plan");
    expect(cardOf("elevenlabs")).toHaveTextContent("API key");
    expect(cardOf("elevenlabs").querySelector('[data-capability="voice"]')).toHaveTextContent("Voice");
    // Groups no provider is in are not offered; Memory waits for its providers.
    expect(groupTab("voice")).not.toBeNull();
    expect(groupTab("memory")).toBeNull();
  });

  it("opens on a group, its cards only, with the other groups a click away", async () => {
    renderAddAccount({ step: "choose", group: "images" });
    await waitFor(() => expect(hasCard("fal")).toBe(true));
    expect(groupTab("images")).toHaveAttribute("aria-selected", "true");
    expect(cardIds()).toEqual(expect.arrayContaining(["codex", "openai-api", "fal", "custom"]));
    expect(hasCard("elevenlabs")).toBe(false);
    expect(hasCard("claude-code")).toBe(false);
    // ChatGPT's sign-in makes images inside the plan: it leads.
    expect(cardIds()[0]).toBe("codex");

    fireEvent.mouseDown(groupTab("voice"));
    fireEvent.click(groupTab("voice"));
    await waitFor(() => expect(hasCard("elevenlabs")).toBe(true));
    expect(hasCard("fal")).toBe(false);
  });

  it("narrows to what a search names, counts the matches in each group, and offers them all when the group has none", async () => {
    renderAddAccount({ step: "choose", group: "images" });
    await waitFor(() => expect(hasCard("fal")).toBe(true));
    fireEvent.change(screen.getByRole("searchbox", { name: "Search providers" }), { target: { value: "spoken" } });
    // In Images only OpenAI speaks as well; the other match is a voice provider.
    await waitFor(() => expect(cardIds()).toEqual(["openai-api"]));
    expect(groupTab("voice")).toHaveTextContent("2");

    fireEvent.change(screen.getByRole("searchbox", { name: "Search providers" }), { target: { value: "elevenlabs" } });
    expect(await screen.findByText(/Nothing in Images matches/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show the match in All providers" }));
    await waitFor(() => expect(cardIds()).toEqual(["elevenlabs"]));
    expect(groupTab("all")).toHaveAttribute("aria-selected", "true");
  });

  it("says which providers are connected already, and keeps a connected subscription in Recommended", async () => {
    accounts = [{ provider: "openai-codex", type: "oauth" }];
    renderAddAccount();
    await chooser();
    await waitFor(() => expect(cardOf("codex").querySelector("[data-connected]")).toHaveTextContent("Connected"));
    expect(cardOf("codex")).toHaveAttribute("data-recommended", "true");
    expect(cardOf("claude-code")).toHaveAttribute("data-recommended", "true");
    const recommended = document.querySelector("[data-choice-section='recommended']") as HTMLElement;
    expect(recommended.contains(cardOf("codex"))).toBe(true);
  });

  it("counts router-held Claude subscriptions on Claude Subscription, and only real keys on the API key card", async () => {
    // Rows as `onboard.status` sends them (runtime onboard-status.ts): the router connection, two Claude Max accounts
    // the router holds (stored as its key, `type: "api_key"`), and one pasted Anthropic API key.
    const routed = (prefix: string, name: string) => ({
      id: `anthropic:via:cliproxy:${prefix}`,
      provider: "anthropic",
      providerSwitchedOff: false,
      source: "profile",
      type: "api_key",
      preview: "sk-a...test",
      account: {
        provider: "anthropic",
        profileSource: "oauth",
        fetchedAt: 2000,
        email: `${prefix}@example.test`, // pii-ok: fake
        plan: "Claude Max 20x",
        planLabel: "Claude Max 20x",
        details: { viaRef: `ref-claude-${prefix}` },
      },
      customName: name,
      via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix, ref: `ref-claude-${prefix}`, label: "CLIProxyAPI" },
      place: "routable",
      routable: true,
      billing: "in_your_plan",
      accountKind: "subscription",
    });
    accounts = [
      { id: "cliproxy:default", provider: "cliproxy", source: "profile", type: "api_key", routerType: "cliproxy", customName: "CLIProxyAPI" },
      routed("a1", "D1"),
      routed("a2", "D2"),
      {
        id: "anthropic:key",
        provider: "anthropic",
        providerSwitchedOff: false,
        source: "profile",
        type: "api_key",
        preview: "sk-a...key1",
        place: "routable",
        routable: true,
        billing: "pay_per_use",
        accountKind: "api",
      },
    ];
    renderAddAccount();
    await chooser();
    await waitFor(() => expect(cardOf("claude-code").querySelector("[data-connected]")).toHaveTextContent("2 connected"));
    expect(cardOf("anthropic-api").querySelector("[data-connected]")).toHaveTextContent(/^Connected$/);
  });

  it("excludes memory providers from AI Accounts' Add an account modal", async () => {
    const baseImpl = mocks.request.getMockImplementation()!;
    mocks.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === "memory_accounts.list") {
        return {
          ok: true,
          payload: {
            accounts: [],
            providers: [
              { id: "fold-cloud", name: "Fold", description: "Cloud memory.", runs: "outside", bills: "pay_per_use", takesSaves: true, savesFromAgents: false, connect: "token" },
              { id: "fold-community", name: "Fold Community", description: "Self-hosted Fold.", runs: "outside", bills: "free", takesSaves: false, savesFromAgents: false, connect: "address-and-key" },
            ],
            memories: [],
          },
        };
      }
      return baseImpl(method, params);
    });
    renderAddAccount();
    await chooser();
    expect(groupTab("memory")).toBeNull();
    expect(hasCard("memory:fold-cloud")).toBe(false);
    expect(hasCard("memory:fold-community")).toBe(false);
    expect(mocks.request).not.toHaveBeenCalledWith("memory_accounts.list", expect.anything());
  });
});

describe("connecting", () => {
  it("opens a key card's form beside what it brings, Back keeps the group, and Enter picks a search's one card", async () => {
    renderAddAccount({ step: "choose", group: "voice" });
    await waitFor(() => expect(hasCard("elevenlabs")).toBe(true));
    const search = screen.getByRole("searchbox", { name: "Search providers" });
    fireEvent.change(search, { target: { value: "eleven" } });
    fireEvent.keyDown(search, { key: "Enter" });

    expect(await screen.findByRole("heading", { name: "Connect ElevenLabs" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Create an ElevenLabs key/ })).toBeInTheDocument();
    const save = screen.getByRole("button", { name: "Save provider" });
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "sk_test" } });
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox"));
    expect(save).toBeEnabled();
    const aside = document.querySelector("[data-connect-aside]") as HTMLElement;
    expect(aside.querySelector('[data-capability="voice"]')).toHaveAttribute("title", "Transcription, spoken replies and live calls");
    expect(aside.querySelector("[data-billing]")).toHaveAttribute("data-billing", "pay_per_use");

    fireEvent.click(screen.getByRole("button", { name: "Voice" }));
    await waitFor(() => expect(groupTab("voice")).toHaveAttribute("aria-selected", "true"));
    expect(hasCard("elevenlabs")).toBe(true);
  });

  it("starts a sign-in card's sign-in, which waits for the data terms tick", async () => {
    renderAddAccount();
    await chooser();
    fireEvent.click(cardOf("claude-code"));
    expect(await screen.findByRole("heading", { name: "Connect Claude Subscription" })).toBeInTheDocument();
    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith("onboard.oauth.start", { provider: "anthropic" }));
    expect(await screen.findByRole("button", { name: "Sign in with Anthropic" })).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox"));
    expect(screen.getByRole("link", { name: "Sign in with Anthropic" })).toHaveAttribute("href", "https://auth.example.test/sign-in");
  });

  it("opens a reconnect on its card with the reason, and no way back to the chooser", async () => {
    renderAddAccount({ step: "connect", providerId: "codex", profileId: "openai-codex:plus", notice: "Refreshing this account failed." });
    expect(await screen.findByRole("heading", { name: "Sign in to ChatGPT Subscription again" })).toBeInTheDocument();
    expect(await screen.findByText("Refreshing this account failed.")).toBeInTheDocument();
    expect(document.querySelector("[data-add-account-back]")).toBeNull();
  });
});

describe("the last step", () => {
  it("lists the kind the page is about first, with the runtime's own order after it", async () => {
    renderAddAccount(
      { step: "used-for", profileId: "openai:default", accountName: "OpenAI" },
      { firstKinds: ["spoken-replies", "transcription", "live-voice"] },
    );
    expect(await screen.findByText("OpenAI is connected")).toBeInTheDocument();
    const switches = await screen.findAllByRole("switch");
    expect(switches).toHaveLength(3);
    expect(switches[0]).toHaveAccessibleName(/^Spoken replies/);
    expect(switches[1]).toHaveAccessibleName(/^Chat/);
    expect(switches[2]).toHaveAccessibleName(/^Making images/);
  });
});

/**
 * Every step scrolls in one place, and each scroller in the frame paints an opaque tone with no mask: Chrome keeps
 * LCD text only over an opaque paint, so at 100 % it painted the transparent, masked card list again on every frame
 * of a scroll, and the cards stuttered (Frank, 2026-11-15). The layer itself is measured in a browser
 * (e2e/dialog-scrollers.spec.ts).
 */
describe("scrolling", () => {
  const classOf = (el: Element) => el.getAttribute("class") ?? "";
  const scrollersIn = (dialog: HTMLElement) =>
    [...dialog.querySelectorAll("*")].filter((el) => /(^|\s)overflow(-y)?-(auto|scroll)(\s|$)/.test(classOf(el)));

  function expectOneOpaqueScrollerAround(dialog: HTMLElement, content: Element) {
    const scrollers = scrollersIn(dialog);
    for (const scroller of scrollers) {
      expect(classOf(scroller), "a scroller paints an opaque tone").toMatch(/(^|\s)bg-(background|sidebar|card)(\s|$)/);
      expect(classOf(scroller)).not.toContain("mask-image");
    }
    expect(scrollers.filter((scroller) => scroller.contains(content)), "one scroller holds the content").toHaveLength(1);
  }

  it("holds the cards, a form and the last step's uses each in one opaque scroller", async () => {
    renderAddAccount();
    const dialog = await chooser();
    expectOneOpaqueScrollerAround(dialog, cardOf("elevenlabs"));

    fireEvent.click(cardOf("elevenlabs"));
    expectOneOpaqueScrollerAround(dialog, await screen.findByLabelText("API key"));
    cleanup();

    renderAddAccount({ step: "used-for", profileId: "openai:default", accountName: "OpenAI" });
    const [first] = await screen.findAllByRole("switch");
    expectOneOpaqueScrollerAround(screen.getByRole("dialog"), first);
  });
});
