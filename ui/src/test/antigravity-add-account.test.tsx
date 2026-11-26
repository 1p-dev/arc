/** @vitest-environment jsdom */

import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cardOf, hasCard, renderAddAccount } from "@/test/helpers/add-account";

/**
 * Google Antigravity in Add an account (plan A-1126-42, the sketch Frank
 * approved on 26 Nov 2026): its card sits with the subscriptions, says it is
 * set up in a chat and bills in the plan, and opens on a step with no sign-in
 * button and no key field, only "Set up with my assistant", which starts a
 * chat on the antigravity-setup skill. The other cards are unchanged.
 */

const mocks = vi.hoisted(() => ({ request: vi.fn(), startChat: vi.fn(async () => undefined) }));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: mocks.request, httpBaseUrl: "https://gateway.example.test", token: "test-token" }),
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/hooks/useStartChat", () => ({ useStartChat: () => mocks.startChat }));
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

/** `providers.available`: two sign-ins and a key. Google Antigravity has no row: its card says how it bills itself. */
const ROWS = [
  {
    id: "anthropic",
    label: "Anthropic",
    newAccount: { key: { serves: ["chat"], phrase: "pay_per_use" }, signIn: { serves: ["chat", "image-description"], phrase: "in_your_plan" } },
  },
  {
    id: "openai-codex",
    label: "OpenAI Codex",
    newAccount: { key: { serves: ["chat"], phrase: "pay_per_use" }, signIn: { serves: ["chat", "image-generation"], phrase: "in_your_plan" } },
  },
  { id: "openai", label: "OpenAI", newAccount: { key: { serves: ["chat", "embedding"], phrase: "pay_per_use" } } },
];

beforeEach(() => {
  mocks.startChat.mockClear();
  mocks.request.mockReset();
  mocks.request.mockImplementation(async (method: string) => {
    switch (method) {
      case "providers.available":
        return { ok: true, payload: { providers: ROWS } };
      case "onboard.status":
        return { ok: true, payload: { providers: [] } };
      default:
        return { ok: false, error: { message: `unexpected ${method}` } };
    }
  });
});

afterEach(() => cleanup());

const SIGNING_IN_TEXT =
  "Your Google subscription (Google AI Pro or Ultra, or free use) works through Google's own Antigravity app. Arc installs that app on one of your computers, you sign in to Google there, and Arc sends your Antigravity agents' instructions to it. Your sign-in stays on that computer, in Google's app: Arc doesn't copy it, and nothing switches between Google accounts. Your assistant sets this up with you in a chat.";

describe("the Google Antigravity card", () => {
  it("is listed with the subscriptions, set up in a chat and in your plan, with a dashed edge and no capability chips", async () => {
    renderAddAccount();
    await waitFor(() => expect(hasCard("google-antigravity")).toBe(true));
    const card = cardOf("google-antigravity");
    const recommended = document.querySelector("[data-choice-section='recommended']") as HTMLElement;
    expect(recommended.contains(card)).toBe(true);
    expect(within(card).getByText("Google Antigravity")).toBeInTheDocument();
    expect(within(card).getByText("Set up in a chat")).toBeInTheDocument();
    expect(card.querySelector("[data-billing]")).toHaveAttribute("data-billing", "in_your_plan");
    expect(card.querySelector("[data-capability]")).toBeNull();
    expect(card.className).toContain("outline-dashed");
  });

  it("leaves the other cards as they were: signed in, with no dashed edge", async () => {
    renderAddAccount();
    await waitFor(() => expect(hasCard("codex")).toBe(true));
    for (const id of ["codex", "claude-code"]) {
      expect(cardOf(id)).toHaveTextContent("Sign in");
      expect(cardOf(id)).not.toHaveTextContent("Set up in a chat");
      expect(cardOf(id).className).not.toContain("outline-dashed");
    }
    expect(cardOf("openai-api")).toHaveTextContent("API key");
    expect(cardOf("openai-api").className).not.toContain("outline-dashed");
  });

  it("is found by a search for a chat or a plan", async () => {
    renderAddAccount();
    await waitFor(() => expect(hasCard("google-antigravity")).toBe(true));
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "antigravity" } });
    await waitFor(() => expect(hasCard("codex")).toBe(false));
    expect(hasCard("google-antigravity")).toBe(true);
  });
});

describe("the Google Antigravity card opened", () => {
  it("has no sign-in button and no key field, only the panel, the three steps and Set up with my assistant", async () => {
    renderAddAccount({ step: "connect", providerId: "google-antigravity" });
    const dialog = await screen.findByRole("dialog", { name: "Connect Google Antigravity" });
    const form = await waitFor(() => {
      const found = dialog.querySelector("[data-assistant-setup]");
      if (!found) throw new Error("no assistant setup form");
      return found as HTMLElement;
    });
    expect(dialog.querySelector("input")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: /^Sign in/ })).toBeNull();
    expect(within(dialog).getByText("Google AI Pro or Ultra, or free use")).toBeInTheDocument();
    expect(within(form).getByText("Signing in works differently here")).toBeInTheDocument();
    const panelText = [...form.querySelectorAll("p")]
      .slice(1, 3)
      .map((p) => p.textContent?.replace(/\s+/g, " ").trim())
      .join(" ");
    expect(panelText).toBe(SIGNING_IN_TEXT);
    expect(form.querySelectorAll("ol > li")).toHaveLength(3);
    expect(within(form).getAllByRole("button")).toHaveLength(1);
    expect(within(form).getByText("Opens a chat with your assistant. Nothing is installed until you say so there.")).toBeInTheDocument();
    // The side panel: how it bills, its terms and its pages.
    const aside = dialog.querySelector("[data-connect-aside]") as HTMLElement;
    expect(within(aside).getByText("About Google Antigravity")).toBeInTheDocument();
    expect(aside.querySelector("[data-billing]")).toHaveAttribute("data-billing", "in_your_plan");
    expect(aside.querySelector("[data-billing-meaning]")).toHaveTextContent(/^Your Google subscription covers it\.$/);
    // What Google says, line by line, with its staff answer linked; no older terms line.
    const known = [...aside.querySelectorAll("[data-connect-known] li")].map((li) => li.textContent?.trim());
    expect(known).toEqual([
      "Using Google's official Antigravity app with your own sign-in, for your own interactive work, is permitted. Google's answer",
      "In apps like Arc, your plan gives you its Gemini models. Claude models stay in Google's own apps.",
      "No switching between accounts and no reusing a sign-in elsewhere. Arc does neither.",
      "Any enforcement by Google applies to Antigravity and Gemini CLI access, not your whole Google account.",
    ]);
    expect(within(aside).getByText("What Google says")).toBeInTheDocument();
    expect(within(aside).getByRole("link", { name: /Google's answer/ })).toHaveAttribute(
      "href",
      "https://discuss.ai.google.dev/t/conflicting-guidance-on-using-t3-code-with-personal-google-ai-subscriptions/197131/3",
    );
    expect(within(aside).queryByText("Its terms")).toBeNull();
    expect(within(aside).getByRole("link", { name: /Pricing/ })).toHaveAttribute("href", "https://one.google.com/about/plans");
  });

  it("starts a chat with the setup prompt and the antigravity-setup skill", async () => {
    renderAddAccount({ step: "connect", providerId: "google-antigravity" });
    fireEvent.click(await screen.findByRole("button", { name: "Set up with my assistant" }));
    await waitFor(() => expect(mocks.startChat).toHaveBeenCalledTimes(1));
    expect(mocks.startChat).toHaveBeenCalledWith({
      prompt: "Set up Google Antigravity for me using the antigravity-setup skill. Ask me which of my computers to use.",
      skills: ["antigravity-setup"],
    });
  });

  it("leaves a sign-in card's step as it was: a sign-in, no assistant button, the shared billing words", async () => {
    renderAddAccount({ step: "connect", providerId: "claude-code" });
    const dialog = await screen.findByRole("dialog", { name: "Connect Claude Subscription" });
    await waitFor(() => expect(dialog.querySelector("[data-billing-meaning]")).not.toBeNull());
    expect(dialog.querySelector("[data-billing-meaning]")).toHaveTextContent(/^A subscription serves it inside the plan\.$/);
    expect(dialog.querySelector("[data-connect-known]")).toBeNull();
    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith("onboard.oauth.start", expect.anything()));
    expect(screen.queryByRole("button", { name: "Set up with my assistant" })).toBeNull();
    expect(document.querySelector("[data-assistant-setup]")).toBeNull();
  });
});
