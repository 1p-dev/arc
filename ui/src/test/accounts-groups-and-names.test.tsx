/** @vitest-environment jsdom */

/**
 * The Accounts page names an account one way and groups accounts by type.
 *
 * Name (Frank, 2026-11-14): the operator's name for the connection, else the
 * account's email, else the provider's name. The second line drops the email and
 * keeps the plan. The name is renamed where it stands, through the same call as
 * the account window's title.
 *
 * Groups: accounts of the same TYPE (provider and kind) that sit next to each
 * other, two or more, make a group with a header naming the type and carrying the
 * kind once. An account alone in its type has no header and is not drawn inside a
 * group. "xAI subscription" beside "xAI API" is two rows, not xAI's group.
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}) },
    providerOrder: [] as string[],
    routing: {
      getTable: vi.fn(async () => ({ providerOrder: [] as string[] })),
      setTable: vi.fn(async () => undefined),
    },
  };
});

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
vi.mock("@/components/setup/ProviderSetupScreen", () => ({ ProviderSetupScreen: () => null }));
vi.mock("@/components/setup/ProviderHelpVideo", () => ({ ProviderHelpVideo: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("@/components/ProviderDetailModal", () => ({ ProviderDetailModal: () => null }));
vi.mock("@/components/ModelPickerModal", () => ({ isModelFresh: () => true, modelVersion: () => 1 }));
vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import { ProvidersSection } from "@/components/settings/ProvidersSection";

type Row = Record<string, unknown>;

const oauth = (id: string, provider: string, extra: Row = {}): Row => ({
  id,
  provider,
  source: "profile",
  type: "oauth",
  accountKind: "subscription",
  ...extra,
});
const key = (id: string, provider: string, extra: Row = {}): Row => ({
  id,
  provider,
  source: "profile",
  type: "api_key",
  accountKind: "api",
  ...extra,
});
const account = (provider: string, extra: Row): Row => ({ provider, profileSource: "oauth", fetchedAt: 1, ...extra });

const usedRow = (kind: string, routable: boolean, phrase = "in_your_plan") => ({
  kind,
  place: routable ? "routable" : "not_routable",
  routable,
  phrase,
  canBill: phrase === "pay_per_use" || phrase === "plan_can_cost_extra",
});
const PLAN_USES = [usedRow("chat", true), usedRow("image-description", true), usedRow("pdf-reading", true)];

function serve(providers: Row[], providerOrder: string[] = [], usedFor: Record<string, Row[]> = {}) {
  state.routing.getTable.mockResolvedValue({ providerOrder });
  state.request.mockReset();
  state.request.mockImplementation(async (method: string, ...arguments_: unknown[]) => {
    if (method === "onboard.status") return { ok: true, payload: { providers } };
    if (method === "config.get") return { ok: true, payload: { config: {} } };
    if (method === "routing.flagships") return { ok: true, payload: { flagships: {} } };
    if (method === "providers.usedFor") {
      const params = (arguments_ as unknown[])[0] as { profileId: string } | undefined;
      const rows = usedFor[params?.profileId ?? ""];
      return rows
        ? { ok: true, payload: { ok: true, profileId: params?.profileId, stepOpen: false, rows } }
        : { ok: false, error: { message: "unknown" } };
    }
    return { ok: true, payload: {} };
  });
}

const rows = () => [...document.querySelectorAll<HTMLElement>("[data-routing-row]")];
const rowOf = (id: string) => document.querySelector<HTMLElement>(`[data-routing-row="${id}"]`)!;
const headers = () => [...document.querySelectorAll<HTMLElement>("[data-account-group]")];
const titleOf = (id: string) => rowOf(id).querySelector("[data-rename-account]")?.textContent;
/** The row's second line: the account line under the name. */
const secondLine = (id: string) => rowOf(id).querySelector("p.text-xs")?.textContent ?? "";

beforeEach(() => {
  state.routing.getTable.mockClear();
});

describe("what an account is called", () => {
  it("is the connection's name when it has one, whatever else it holds", async () => {
    serve([oauth("anthropic:a", "anthropic", { customName: "Work", account: account("anthropic", { email: "ada@example.com", planLabel: "Claude Pro" }) })]);
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(titleOf("anthropic:a")).toBe("Work");
  });

  it("is the email, in full, when there is no name", async () => {
    serve([oauth("anthropic:a", "anthropic", { account: account("anthropic", { email: "ada@example.com", planLabel: "Claude Pro" }) })]);
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(titleOf("anthropic:a")).toBe("ada@example.com");
  });

  it("is the provider's name when there is neither, as an API key reads", async () => {
    serve([key("openai:default", "openai"), key("xai:default", "xai")]);
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(titleOf("openai:default")).toBe("OpenAI");
    expect(titleOf("xai:default")).toBe("xAI");
  });

  it("keeps the email off the second line, which holds the plan and the kind", async () => {
    serve([oauth("anthropic:a", "anthropic", { account: account("anthropic", { email: "ada@example.com", planLabel: "Claude Pro" }) })]);
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(1));
    const line = secondLine("anthropic:a");
    expect(line).not.toContain("ada@");
    expect(line).not.toContain("**");
    expect(line).toContain("Claude Pro");
    expect(rowOf("anthropic:a").querySelector("[data-account-kind]")?.textContent).toBe("Subscription");
  });

  it("names the provider on a lone row's second line when the title is not the provider", async () => {
    serve([oauth("xai:me", "xai", { customName: "ME", account: account("xai", { planLabel: "SuperGrok" }) })]);
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(secondLine("xai:me")).toContain("xAI");
    expect(secondLine("xai:me")).toContain("SuperGrok");
  });
});

describe("the rename target", () => {
  it("is the name and its pencil, with a pencil that shows when the row is hovered or has focus, and always on touch", async () => {
    serve([oauth("anthropic:a", "anthropic", { customName: "Work" })]);
    render(<ProvidersSection />);
    await waitFor(() => expect(titleOf("anthropic:a")).toBe("Work"));
    const line = rowOf("anthropic:a").querySelector<HTMLElement>("[data-rename-account]")!;
    // 32px tall on desktop and 44px on touch, across the name's column, without making the row taller.
    expect(line.className).toContain("min-h-8");
    expect(line.className).toContain("[@media(pointer:coarse)]:min-h-11");
    // From the name's first character to the pencil's right edge, and no wider: the space right of it is the row's.
    expect(line.className).toContain("w-fit");
    expect(line.className).not.toContain("w-[calc");
    expect(line.className).not.toMatch(/(^| )-?m[xl]-/);
    expect(line.className).not.toMatch(/(^| )p[xlr]-/);
    expect(line.className).toContain("-my-1.5");
    // The pencil answers the row's hover and the row's focus, not only the name's, and stays on touch.
    const pencil = line.querySelector("svg")!;
    const classes = pencil.getAttribute("class") ?? "";
    expect(classes).toContain("group-hover:opacity-100");
    expect(classes).toContain("group-focus-within:opacity-100");
    expect(classes).toContain("[@media(pointer:coarse)]:opacity-100");
    expect(rowOf("anthropic:a").className).toContain("group");
    // A press on the name, not just on the icon, opens the editor.
    fireEvent.click(line.querySelector("span")!);
    expect(await screen.findByRole("textbox", { name: "Connection name" })).toBeInTheDocument();
  });
});

describe("renaming an account on its row", () => {
  it("saves through the account window's call on Enter", async () => {
    serve([oauth("anthropic:a", "anthropic", { account: account("anthropic", { email: "ada@example.com" }) })]);
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(1));
    fireEvent.click(rowOf("anthropic:a").querySelector("[data-rename-account]")!);
    const field = await screen.findByRole("textbox", { name: "Connection name" });
    expect((field as HTMLInputElement).placeholder).toBe("ada@example.com");
    fireEvent.change(field, { target: { value: "  Work  " } });
    fireEvent.submit(field.closest("form")!);
    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("providers.setAccountName", { profileId: "anthropic:a", name: "Work" }),
    );
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Connection name" })).toBeNull());
    expect(titleOf("anthropic:a")).toBe("Work");
  });

  it("goes back to the email when the name is saved empty", async () => {
    serve([oauth("anthropic:a", "anthropic", { customName: "Work", account: account("anthropic", { email: "ada@example.com" }) })]);
    render(<ProvidersSection />);
    await waitFor(() => expect(titleOf("anthropic:a")).toBe("Work"));
    fireEvent.click(rowOf("anthropic:a").querySelector("[data-rename-account]")!);
    const field = await screen.findByRole("textbox", { name: "Connection name" });
    fireEvent.change(field, { target: { value: "" } });
    fireEvent.submit(field.closest("form")!);
    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("providers.setAccountName", { profileId: "anthropic:a", name: null }),
    );
    await waitFor(() => expect(titleOf("anthropic:a")).toBe("ada@example.com"));
  });

  it("leaves the name as it was on Escape, and saves nothing", async () => {
    serve([oauth("anthropic:a", "anthropic", { customName: "Work" })]);
    render(<ProvidersSection />);
    await waitFor(() => expect(titleOf("anthropic:a")).toBe("Work"));
    fireEvent.click(rowOf("anthropic:a").querySelector("[data-rename-account]")!);
    const field = await screen.findByRole("textbox", { name: "Connection name" });
    fireEvent.change(field, { target: { value: "Something else" } });
    fireEvent.keyDown(field, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Connection name" })).toBeNull());
    expect(titleOf("anthropic:a")).toBe("Work");
    expect(state.request).not.toHaveBeenCalledWith("providers.setAccountName", expect.anything());
  });
});

describe("the rename field on a row", () => {
  const open = async (extra: Row = {}) => {
    serve([oauth("anthropic:a", "anthropic", { customName: "Work", account: account("anthropic", { email: "ada@example.com" }), ...extra })]);
    render(<ProvidersSection />);
    await waitFor(() => expect(titleOf("anthropic:a")).toBe("Work"));
    fireEvent.click(rowOf("anthropic:a").querySelector("[data-rename-account]")!);
    return screen.findByRole("textbox", { name: "Connection name" });
  };

  it("is the title itself becoming editable: no box, the title's own type, two small icon buttons named for what they do", async () => {
    const field = await open();
    // The name's own type, not a large boxed input.
    expect(field.className).toContain("text-sm");
    expect(field.className).toContain("font-medium");
    expect(field.className).toContain("border-b");
    expect(field.className).not.toContain("border-input");
    expect(field.className).not.toContain("h-10");
    const save = screen.getByRole("button", { name: "Save name" });
    const cancel = screen.getByRole("button", { name: "Cancel" });
    // Icons, not words: no "Save" pill and no "Cancel" button text.
    expect(save.textContent).toBe("");
    expect(cancel.textContent).toBe("");
    // At the row's control size, and 44px on a touch screen.
    expect(save.className).toContain("size-8");
    expect(save.className).toContain("[@media(pointer:coarse)]:size-11");
  });

  it("saves when the field is left, and not when it moves to its own Cancel", async () => {
    const field = await open();
    fireEvent.change(field, { target: { value: "Play" } });
    fireEvent.blur(field);
    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("providers.setAccountName", { profileId: "anthropic:a", name: "Play" }),
    );
  });

  it("leaves nothing saved when it is cancelled, though the field loses focus", async () => {
    const field = await open();
    fireEvent.change(field, { target: { value: "Play" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.blur(field);
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Connection name" })).toBeNull());
    expect(state.request).not.toHaveBeenCalledWith("providers.setAccountName", expect.anything());
  });
});

describe("groups of accounts", () => {
  it("gives a type with two accounts one header that carries the kind, and none of its rows repeat it", async () => {
    serve([oauth("anthropic:a", "anthropic"), oauth("anthropic:b", "anthropic"), oauth("anthropic:c", "anthropic")]);
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(headers()).toHaveLength(1);
    expect(headers()[0].textContent).toContain("Claude");
    expect(headers()[0].querySelector("[data-account-kind]")?.textContent).toBe("Subscription");
    for (const row of rows()) {
      const own = [...row.querySelectorAll("[data-account-kind]")].filter((tag) => !tag.closest("[data-group-header]"));
      expect(own).toHaveLength(0);
    }
    // The header is the first row's band, and the dotted link is under it, between the rows.
    expect(rowOf("anthropic:a").contains(headers()[0])).toBe(true);
    expect(rowOf("anthropic:a").querySelector("[data-group-link]")).toBeNull();
    expect(rowOf("anthropic:b").querySelector("[data-group-link]")).not.toBeNull();
    expect(rowOf("anthropic:c").querySelector("[data-group-link]")).not.toBeNull();
    expect(rowOf("anthropic:b").querySelector("[data-group-link]")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("gives a lone account no header and does not draw it inside the group above", async () => {
    // A single ChatGPT account between two multi-account types.
    serve([
      oauth("anthropic:a", "anthropic"),
      oauth("anthropic:b", "anthropic"),
      oauth("openai-codex:sent", "openai-codex", { customName: "SENT" }),
      key("openai:g1", "openai"),
      key("openai:g2", "openai"),
    ], ["anthropic", "openai-codex", "openai"]);
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(5));
    expect(headers().map((header) => header.getAttribute("data-account-group"))).toEqual(["anthropic", "openai"]);
    const lone = rowOf("openai-codex:sent");
    expect(lone.querySelector("[data-account-group]")).toBeNull();
    expect(lone.querySelector("[data-group-link]")).toBeNull();
    // It carries its own provider and kind, since no header says them for it.
    expect(lone.querySelector("[data-account-kind]")?.textContent).toBe("Subscription");
    expect(secondLine("openai-codex:sent")).toContain("ChatGPT");
    // Neither group's header sits on it, and the next group starts fresh below it.
    expect(rowOf("openai:g1").contains(headers()[1])).toBe(true);
    expect(rowOf("openai:g1").querySelector("[data-group-link]")).toBeNull();
  });

  it("keeps xAI's subscription and API key as two rows of their own, not xAI's group", async () => {
    serve([
      oauth("xai:me", "xai", { customName: "ME", account: account("xai", { planLabel: "SuperGrok" }) }),
      key("xai:default", "xai"),
    ]);
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(headers()).toHaveLength(0);
    expect(document.querySelector("[data-group-link]")).toBeNull();
    expect(rowOf("xai:me").querySelector("[data-account-kind]")?.textContent).toBe("Subscription");
    expect(rowOf("xai:default").querySelector("[data-account-kind]")?.textContent).toBe("API");
    expect(titleOf("xai:default")).toBe("xAI");
  });

  it("never re-sorts the order to make a group: two of a type with another between them are not grouped", async () => {
    serve(
      [oauth("anthropic:a", "anthropic"), key("anthropic:k", "anthropic"), oauth("anthropic:b", "anthropic")],
      ["anthropic"],
    );
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [oauth("anthropic:a", "anthropic"), key("anthropic:k", "anthropic"), oauth("anthropic:b", "anthropic")],
            accountOrder: { anthropic: ["anthropic:a", "anthropic:k", "anthropic:b"] },
          },
        };
      }
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      return { ok: true, payload: {} };
    });
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(rows().map((row) => row.getAttribute("data-routing-row"))).toEqual(["anthropic:a", "anthropic:k", "anthropic:b"]);
    expect(headers()).toHaveLength(0);
    expect(document.querySelector("[data-group-link]")).toBeNull();
  });
});

describe("what a group is used for, said once", () => {
  const claudeThree = () => [oauth("anthropic:a", "anthropic"), oauth("anthropic:b", "anthropic"), oauth("anthropic:c", "anthropic")];
  const usedPanels = () => [...document.querySelectorAll<HTMLElement>("[data-used-for]")].map((el) => el.getAttribute("data-used-for"));

  it("shows the shared line once for a group whose accounts are used the same, and not on each row", async () => {
    serve(claudeThree(), [], { "anthropic:a": PLAN_USES, "anthropic:b": PLAN_USES, "anthropic:c": PLAN_USES });
    render(<ProvidersSection />);
    await waitFor(() => expect(document.querySelectorAll("[data-group-used-for]")).toHaveLength(1));
    expect(document.querySelector("[data-group-used-for]")?.textContent).toContain(
      "Used for Chat, Describing images and Reading PDFs. All in your plan.",
    );
    expect(usedPanels()).toEqual([]);
    expect(document.body.textContent?.match(/Used for Chat, Describing images/g)).toHaveLength(1);
  });

  it("gives only the account that differs a line saying how, under the shared one", async () => {
    serve(claudeThree(), [], {
      "anthropic:a": PLAN_USES,
      "anthropic:b": PLAN_USES,
      "anthropic:c": [usedRow("chat", true), usedRow("image-description", true), usedRow("pdf-reading", false)],
    });
    render(<ProvidersSection />);
    await waitFor(() => expect(usedPanels()).toEqual(["anthropic:c"]));
    expect(document.querySelectorAll("[data-group-used-for]")).toHaveLength(1);
    expect(document.querySelector("[data-group-used-for]")?.textContent).toContain("Reading PDFs");
    expect(rowOf("anthropic:c").querySelector("[data-used-for]")?.textContent).toContain("Not used for Reading PDFs.");
    expect(rowOf("anthropic:a").querySelector("[data-used-for]")).toBeNull();
  });

  it("opens each account's own panel under it when the group's line is opened, so a switch is on one account", async () => {
    serve(claudeThree(), [], { "anthropic:a": PLAN_USES, "anthropic:b": PLAN_USES, "anthropic:c": PLAN_USES });
    render(<ProvidersSection />);
    await waitFor(() => expect(document.querySelectorAll("[data-group-used-for]")).toHaveLength(1));
    fireEvent.click(document.querySelector("[data-group-used-for] button")!);
    await waitFor(() => expect(usedPanels()).toEqual(["anthropic:a", "anthropic:b", "anthropic:c"]));
    // The line stays the shared summary when opened (its chevron turns up); no second sentence replaces it.
    expect(document.querySelector("[data-group-used-for]")?.textContent).toContain(
      "Used for Chat, Describing images and Reading PDFs. All in your plan.",
    );
    expect(document.querySelector("[data-group-used-for]")?.textContent).not.toContain("switches are under it");
    expect(document.querySelector("[data-group-used-for] button")?.getAttribute("aria-expanded")).toBe("true");
    const switches = rowOf("anthropic:b").querySelectorAll("[role=switch]");
    expect(switches.length).toBeGreaterThan(0);
    expect(switches[0].getAttribute("aria-label")).toContain("Claude");
    // No link to the kinds' pages: the Order link is gone.
    expect(rowOf("anthropic:b").textContent).not.toContain("Order");
  });

  it("keeps a lone account's own line", async () => {
    serve([oauth("openai-codex:sent", "openai-codex", { customName: "SENT" })], [], { "openai-codex:sent": PLAN_USES });
    render(<ProvidersSection />);
    await waitFor(() => expect(usedPanels()).toEqual(["openai-codex:sent"]));
    expect(document.querySelector("[data-group-used-for]")).toBeNull();
  });
});

describe("moving a row past a group", () => {
  it("takes a lone row below the whole group on Move later, never into it", async () => {
    serve(
      [oauth("openai-codex:sent", "openai-codex", { customName: "SENT" }), oauth("anthropic:a", "anthropic"), oauth("anthropic:b", "anthropic"), oauth("anthropic:c", "anthropic")],
      ["openai-codex", "anthropic"],
    );
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(4));
    expect(rows()[0].getAttribute("data-routing-row")).toBe("openai-codex:sent");
    fireEvent.keyDown(screen.getByRole("button", { name: "Reorder SENT, or press for options" }), { key: "ArrowDown", altKey: true });
    await waitFor(() =>
      expect(state.routing.setTable).toHaveBeenCalledWith(expect.objectContaining({ providerOrder: ["anthropic", "openai-codex"] })),
    );
  });

  it("takes a lone row above the whole group on Move earlier", async () => {
    serve(
      [oauth("anthropic:a", "anthropic"), oauth("anthropic:b", "anthropic"), oauth("anthropic:c", "anthropic"), oauth("openai-codex:sent", "openai-codex", { customName: "SENT" })],
      ["anthropic", "openai-codex"],
    );
    state.routing.setTable.mockClear();
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(4));
    fireEvent.keyDown(screen.getByRole("button", { name: "Reorder SENT, or press for options" }), { key: "ArrowUp", altKey: true });
    await waitFor(() =>
      expect(state.routing.setTable).toHaveBeenCalledWith(expect.objectContaining({ providerOrder: ["openai-codex", "anthropic"] })),
    );
  });

  it("moves a member inside its group by one place, writing the account order", async () => {
    serve(
      [oauth("anthropic:a", "anthropic"), oauth("anthropic:b", "anthropic"), oauth("anthropic:c", "anthropic")],
      ["anthropic"],
    );
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(3));
    const grip = rowOf("anthropic:b").querySelector("[data-routing-grip]")!;
    fireEvent.keyDown(grip, { key: "ArrowUp", altKey: true });
    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("providers.setAccountOrder", {
        provider: "anthropic",
        order: ["anthropic:b", "anthropic:a", "anthropic:c"],
      }),
    );
  });
});

describe("Pay per use beside the kind", () => {
  const PER_USE = [usedRow("chat", false, "pay_per_use"), usedRow("embedding", true, "pay_per_use")];
  const kindTag = (id: string) => rowOf(id).querySelector("[data-account-kind]");

  it("shows the shared chip right after API on a key whose uses all bill per use, and not on a subscription", async () => {
    serve(
      [key("xai:default", "xai"), oauth("anthropic:a", "anthropic", { customName: "Work" })],
      ["xai", "anthropic"],
      { "xai:default": PER_USE, "anthropic:a": PLAN_USES },
    );
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(2));
    await waitFor(() => expect(rowOf("xai:default").querySelector("[data-billing]")).not.toBeNull());
    const chip = rowOf("xai:default").querySelector("[data-billing]")!;
    expect(chip.getAttribute("data-billing")).toBe("pay_per_use");
    expect(chip.textContent).toBe("Pay per use");
    // Straight after the API tag, in the same line.
    expect(kindTag("xai:default")?.textContent).toBe("API");
    expect(kindTag("xai:default")?.nextElementSibling).toBe(chip);
    // A subscription is called out for nothing here: "In your plan" stays in Used for.
    expect(kindTag("anthropic:a")?.textContent).toBe("Subscription");
    expect(rowOf("anthropic:a").querySelector("p [data-billing]")).toBeNull();
  });

  it("takes the phrase from the runtime's answer, not from the kind tag", async () => {
    // An API key whose uses are not all per use gets no chip.
    serve([key("xai:default", "xai")], [], { "xai:default": [usedRow("chat", true, "in_your_plan"), usedRow("embedding", true, "pay_per_use")] });
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(1));
    await waitFor(() => expect(document.querySelector("[data-used-for]")).not.toBeNull());
    expect(kindTag("xai:default")?.textContent).toBe("API");
    expect(rowOf("xai:default").querySelector("p [data-billing]")).toBeNull();
  });

  it("puts it on the group's header beside the kind when every key of the group bills per use, and not on its rows", async () => {
    serve(
      [key("openai:a", "openai"), key("openai:b", "openai")],
      ["openai"],
      { "openai:a": PER_USE, "openai:b": PER_USE },
    );
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(2));
    await waitFor(() => expect(headers()[0]?.querySelector("[data-billing]")).not.toBeNull());
    const header = headers()[0];
    expect(header.querySelector("[data-account-kind]")?.nextElementSibling?.getAttribute("data-billing")).toBe("pay_per_use");
    for (const id of ["openai:a", "openai:b"]) {
      const own = [...rowOf(id).querySelectorAll("[data-billing]")].filter((chip) => !chip.closest("[data-group-header]"));
      expect(own).toHaveLength(0);
    }
  });
});
