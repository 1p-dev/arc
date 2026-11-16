/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Admin › Communications › Webhooks, redesigned on 2026-11-15 as Phone lines'
 * sibling: one section per kind saying what a post to it does, a row per
 * webhook with its address, a switch for the runtime's own and Revoke behind
 * a confirmation. The cases worth guarding are the silent ones: a revoke sent
 * without asking or to the wrong method, a switch that writes the wrong way, a
 * token-checked webhook called a secret address, a filter that hides
 * everything without saying so, and a page its skill does not describe.
 */
const h = vi.hoisted(() => {
  const now = Date.now();
  const endpoint = (patch: Record<string, unknown>) => ({
    source: "agent",
    owner: "main",
    creator: "main",
    auth: { mode: "path" },
    enabled: true,
    fireCount: 0,
    lastFiredAt: null,
    lastError: null,
    createdAt: now - 86_400_000,
    expiresAt: null,
    revocable: true,
    ...patch,
  });
  const LIST = {
    publicUrl: "https://tenant.example.test",
    counts: { oneShot: 1, flowTrigger: 1, consumer: 0, endpoint: 3 },
    oneShots: [
      {
        kind: "one_shot",
        name: "approval-3f9c2e",
        url: "https://tenant.example.test/webhooks/approval-3f9c2e",
        createdAt: now - 60_000,
        lastFiredAt: null,
        fireCount: 0,
        signed: false,
        revocable: true,
        runId: "run_8c1e44f02b7d",
        expiresAt: now + 30_000,
      },
    ],
    flowTriggers: [
      {
        kind: "flow_trigger",
        name: "website-enquiries",
        url: "https://tenant.example.test/webhooks/website-enquiries",
        createdAt: now - 86_400_000,
        lastFiredAt: now - 3_600_000,
        fireCount: 17,
        signed: false,
        revocable: false,
        flowName: "Website enquiries",
        subscriptionId: "sub_flow_1",
      },
    ],
    consumers: [],
    endpoints: [
      endpoint({ id: "whk_wake", name: "wake", kind: "agent_turn", source: "config", auth: { mode: "bearer" }, url: "https://tenant.example.test/webhooks/wake" }),
      endpoint({
        id: "whk_gh",
        name: "github-push",
        kind: "notify",
        auth: { mode: "hmac", signingHeader: "X-Hub-Signature-256" },
        url: "https://tenant.example.test/webhooks/github-push",
        fireCount: 128,
      }),
      endpoint({
        id: "whk_up",
        name: "uptime-alerts",
        kind: "agent_turn",
        enabled: false,
        lastError: "The agent turn timed out",
        url: "https://tenant.example.test/webhooks/uptime-alerts",
      }),
    ],
  };
  const request = vi.fn();
  return { LIST, request, gateway: { request }, toastSuccess: vi.fn(), toastError: vi.fn() };
});

vi.mock("@/gateway/hooks", () => ({ useGateway: () => h.gateway }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));
vi.mock("sonner", () => ({ toast: { success: h.toastSuccess, error: h.toastError } }));

import Webhooks, { WEBHOOKS_DESCRIPTION } from "@/pages/Webhooks";
import { HeaderSearchProvider } from "@/contexts/HeaderSearchContext";

type Answer = { ok: boolean; payload?: unknown; error?: { message: string } };

function arm(overrides: Record<string, Answer> = {}) {
  h.request.mockImplementation(async (method: string) => {
    if (overrides[method]) return overrides[method];
    if (method === "webhook.list") return { ok: true, payload: h.LIST };
    if (method === "flow.runtime.capabilities") return { ok: true, payload: { capabilities: { webhooks: { available: true } } } };
    return { ok: true, payload: {} };
  });
}

function requestsFor(method: string) {
  return h.request.mock.calls.filter((call) => call[0] === method).map((call) => call[1] as Record<string, unknown>);
}

function renderPage() {
  return render(
    <HeaderSearchProvider>
      <MemoryRouter initialEntries={["/admin/webhooks"]}>
        <Webhooks />
      </MemoryRouter>
    </HeaderSearchProvider>,
  );
}

/** The row of the webhook with this name. */
async function row(name: string): Promise<HTMLElement> {
  const heading = await screen.findByRole("heading", { name });
  return heading.closest("li") as HTMLElement;
}

beforeEach(() => {
  h.request.mockReset();
  h.toastSuccess.mockClear();
  h.toastError.mockClear();
  arm();
});

afterEach(cleanup);

describe("the page", () => {
  it("says what it does in one line and draws a section per kind, each saying what a post does", async () => {
    renderPage();
    expect(await screen.findByRole("heading", { name: "Webhooks", level: 1 })).toBeInTheDocument();
    expect(screen.getByText(WEBHOOKS_DESCRIPTION)).toBeInTheDocument();
    const sections = screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent);
    expect(sections).toEqual(["Agent turns", "Messages", "Flow triggers", "One-shot"]);
    expect(screen.getByText(/Each post runs a turn for an agent/)).toBeInTheDocument();
    expect(screen.getByText("https://tenant.example.test/webhooks/<name>")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^refresh$/i })).toBeInTheDocument();
  });

  it("says how each webhook checks a caller, its owner, its state and its last error", async () => {
    renderPage();
    const wake = await row("wake");
    expect(within(wake).getByText("Token")).toBeInTheDocument();
    expect(within(wake).getByText("Set in config")).toBeInTheDocument();
    expect(within(wake).queryByRole("button", { name: /revoke/i })).not.toBeInTheDocument();
    expect(within(await row("github-push")).getByText("Signed")).toBeInTheDocument();
    expect(await row("github-push")).toHaveTextContent("Fired 128 times");
    const uptime = await row("uptime-alerts");
    expect(within(uptime).getByText("Secret address")).toBeInTheDocument();
    expect(within(uptime).getByText("Off")).toBeInTheDocument();
    expect(uptime).toHaveTextContent("Last error: The agent turn timed out");
    const flow = await row("website-enquiries");
    expect(flow).toHaveTextContent("Flow: Website enquiries");
    expect(within(flow).getByText("Owned by its flow")).toBeInTheDocument();
    expect(within(flow).queryByRole("switch")).not.toBeInTheDocument();
  });

  it("filters by kind and by the header's filter, and says when nothing matches", async () => {
    renderPage();
    await row("wake");
    fireEvent.click(screen.getByRole("radio", { name: /^Messages/ }));
    expect(screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent)).toEqual(["Messages"]);
    fireEvent.click(screen.getByRole("radio", { name: /^All/ }));
    const filter = screen.getByRole("textbox", { name: "Search Webhooks..." });
    fireEvent.change(filter, { target: { value: "enquiries" } });
    expect(screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent)).toEqual(["Flow triggers"]);
    fireEvent.change(filter, { target: { value: "nothing-like-it" } });
    expect(screen.getByText("No webhooks match “nothing-like-it”")).toBeInTheDocument();
  });
});

describe("what it does", () => {
  it("switches the runtime's own webhook off and on through webhook.setEnabled", async () => {
    renderPage();
    fireEvent.click(within(await row("github-push")).getByRole("switch", { name: "Accept posts at github-push" }));
    await waitFor(() => expect(requestsFor("webhook.setEnabled")).toEqual([{ id: "whk_gh", enabled: false }]));
    fireEvent.click(within(await row("uptime-alerts")).getByRole("switch", { name: "Accept posts at uptime-alerts" }));
    await waitFor(() => expect(requestsFor("webhook.setEnabled")).toEqual([{ id: "whk_gh", enabled: false }, { id: "whk_up", enabled: true }]));
  });

  it("revokes only after the confirmation, through the method its kind needs", async () => {
    renderPage();
    fireEvent.click(within(await row("github-push")).getByRole("button", { name: "Revoke github-push" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Revoke github-push?");
    expect(requestsFor("webhook.endpoint.revoke")).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke webhook" }));
    await waitFor(() => expect(requestsFor("webhook.endpoint.revoke")).toEqual([{ id: "whk_gh", reason: "explicit" }]));
    await waitFor(() => expect(h.toastSuccess).toHaveBeenCalledWith("github-push revoked"));

    fireEvent.click(within(await row("approval-3f9c2e")).getByRole("button", { name: "Revoke approval-3f9c2e" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Revoke webhook" }));
    await waitFor(() => expect(requestsFor("webhook.revoke")).toEqual([{ name: "approval-3f9c2e", reason: "explicit" }]));
  });

  it("says the runtime's words when a revoke is refused", async () => {
    arm({ "webhook.endpoint.revoke": { ok: false, error: { message: "That webhook is already gone." } } });
    renderPage();
    fireEvent.click(within(await row("github-push")).getByRole("button", { name: "Revoke github-push" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Revoke webhook" }));
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith("That webhook is already gone."));
  });
});

describe("its states", () => {
  it("points to the agent when there is no webhook", async () => {
    arm({ "webhook.list": { ok: true, payload: { ...h.LIST, oneShots: [], flowTriggers: [], endpoints: [] } } });
    renderPage();
    expect(await screen.findByText("No webhooks yet")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { level: 2 })).not.toBeInTheDocument();
  });

  it("shows a failed first read with Try again, which reads again", async () => {
    arm({ "webhook.list": { ok: false, error: { message: "The webhook store did not answer" } } });
    renderPage();
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t load the webhooks");
    const reads = requestsFor("webhook.list").length;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(requestsFor("webhook.list").length).toBe(reads + 1));
  });

  it("says so when the runtime has no webhook methods, and when webhooks are switched off", async () => {
    arm({ "webhook.list": { ok: false, error: { message: "unknown method: webhook.list" } } });
    const { unmount } = renderPage();
    expect(await screen.findByText("Webhooks are not available on this runtime")).toBeInTheDocument();
    unmount();
    arm({
      "flow.runtime.capabilities": {
        ok: true,
        payload: { capabilities: { webhooks: { available: false, reason: "hooks.enabled is false" } } },
      },
    });
    renderPage();
    expect(await screen.findByText("Webhooks are switched off on this instance")).toBeInTheDocument();
    expect(screen.getByText("hooks.enabled is false")).toBeInTheDocument();
  });
});

describe("its place", () => {
  const read = (file: string) => readFileSync(file, "utf8");

  it("has a page skill that the Admin router, the page directory and the sitemap all name", () => {
    const skill = read("../runtime/assets/skill-data/ui-webhooks/SKILL.md");
    expect(skill).toMatch(/^name: ui-webhooks$/m);
    expect(skill).toMatch(/^parent: ui-admin$/m);
    for (const words of ["/admin/webhooks", "Agent turns", "Messages", "Secret address", "Revoke webhook", "Accept posts"]) {
      expect(skill).toContain(words);
    }
    expect(read("src/pages/Webhooks.tsx")).toContain('skills: ["ui-webhooks"]');
    expect(read("../runtime/assets/skill-data/ui-admin/SKILL.md")).toContain("| Webhooks (`/admin/webhooks`) | the `ui-webhooks` skill |");
    expect(read("../runtime/assets/skills/ui-assistant-sitemap/SKILL.md")).toContain("(`/admin/webhooks`)");
  });
});
