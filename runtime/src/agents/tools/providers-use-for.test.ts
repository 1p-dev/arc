import { beforeEach, describe, expect, it, vi } from "vitest";
import { normalizePermissionRequestChange } from "../../canon/permission-requests.js";

const mocks = vi.hoisted(() => ({ request: vi.fn(), askForAccess: vi.fn() }));

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (use: (client: { request: typeof mocks.request }) => unknown) =>
    use({ request: mocks.request }),
}));
vi.mock("./permission-request-tool.js", () => ({ askForAccess: mocks.askForAccess }));

const { executeUseFor, formatUseForAccountName } = await import("./providers-use-for.js");

describe("formatUseForAccountName (:via: virtual account display)", () => {
  it("formats :via: profiles with human display name + via label and never raw via:cliproxy:a1", () => {
    expect(
      formatUseForAccountName("anthropic:via:cliproxy:a1", "anthropic", {
        accountName: "Claude 1",
        viaLabel: "CLIProxyAPI",
      }),
    ).toBe("Claude 1 · via CLIProxyAPI");
    expect(formatUseForAccountName("anthropic:via:cliproxy:a1", "anthropic")).toBe("Claude · via CLIProxyAPI");
    expect(formatUseForAccountName("google-antigravity:via:cliproxy:a8", "google-antigravity")).toBe(
      "Google Antigravity · via CLIProxyAPI",
    );
    expect(formatUseForAccountName("anthropic:via:cliproxy:a1", "anthropic")).not.toContain("via:cliproxy:a1");
  });

  it("never falls back to raw profile ids for direct accounts", () => {
    expect(formatUseForAccountName("openai:default", "openai")).toBe("ChatGPT");
    expect(formatUseForAccountName("openai:work", "openai")).toBe("ChatGPT");
    expect(formatUseForAccountName("openai:work", "openai", { accountName: "Work" })).toBe("ChatGPT (Work)");
    expect(formatUseForAccountName("cloud-ollama:default", "cloud-ollama")).toBe("Ollama Cloud");
    expect(formatUseForAccountName("ollama:default", "ollama")).toBe("Ollama");
  });
});

describe("use_for on an account whose plan question is open", () => {
  const words = {
    label: "This account has a paid plan",
    on: "Use draws on the plan first.",
    off: "Each use is charged.",
    fact: "Paid plan",
    answeredOn: "on a paid plan",
    answeredOff: "no paid plan",
    asks: "has a paid plan",
  };

  it.each([
    ["the provider's own words", { words }, "asks whether it has a paid plan, with Allow"],
    ["the ordinary ones where it has none", {}, "asks whether it is on a plan, with Allow"],
  ])("tells the agent what the card asks in %s", async (_name, own, said) => {
    mocks.askForAccess.mockReset().mockResolvedValue({ ok: true, message: "Asked.", requestId: "r1", question: "?" });
    mocks.request.mockReset().mockResolvedValue({
      stepOpen: true,
      planQuestion: { on: "in_your_plan", off: "pay_per_use", onKinds: ["chat"], offKinds: ["chat"], ...own },
      rows: [
        { kind: "chat", place: "not_routable", routable: false, phrase: "in_your_plan", canBill: false, held: true },
      ],
    });
    const answer = await executeUseFor(
      { profileId: "cloud-ollama:default", kinds: ["chat"] },
      { agentId: "main", sessionKey: "agent:main:main" },
    );
    expect(String((answer as { note?: string }).note)).toContain(said);
  });
});

describe("use_for from a sandboxed session", () => {
  let chatEndsTrial = false;
  let startsPerUseModels = false;
  const rows = (canBill: boolean) => ({
    ...(chatEndsTrial ? { chatEndsTrial } : {}),
    rows: [
      {
        kind: "chat",
        place: "not_routable",
        routable: false,
        phrase: canBill ? "pay_per_use" : "in_your_plan",
        canBill,
        ...(startsPerUseModels ? { startsPerUseModels } : {}),
      },
    ],
  });
  let canBill = true;
  const run = (sandboxed: boolean) =>
    executeUseFor(
      { provider: "openai", kinds: ["chat"] },
      { agentId: "main", sessionKey: "agent:main:main", ...(sandboxed ? { sandboxed } : {}) },
    );

  beforeEach(() => {
    canBill = true;
    chatEndsTrial = false;
    startsPerUseModels = false;
    mocks.askForAccess.mockReset().mockResolvedValue({ ok: true, message: "Asked.", requestId: "r1", question: "?" });
    mocks.request
      .mockReset()
      .mockImplementation(async (method: string) =>
        method === "onboard.status"
          ? { providers: [{ id: "openai:default", provider: "openai", source: "profile", displayName: "Pat Work" }] }
          : method === "providers.usedFor"
            ? rows(canBill)
            : {},
      );
  });

  it("raises no card for a use that can bill, and names no account", async () => {
    const answer = await run(true);
    expect(answer).toMatchObject({ status: "error", error: "sandboxed" });
    expect(JSON.stringify(answer)).not.toContain("Pat");
    expect(mocks.askForAccess).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalledWith("providers.setAccountPlace", expect.anything());
  });

  it("still switches on a use that cannot bill", async () => {
    canBill = false;
    expect(await run(true)).toMatchObject({ status: "ok", switchedOn: ["chat"] });
  });

  it("asks on the card for one that cannot bill when its models set to Pay per use would start with it", async () => {
    canBill = false;
    startsPerUseModels = true;
    expect(await run(false)).toMatchObject({ status: "ok", asked: true });
    expect(mocks.request).not.toHaveBeenCalledWith("providers.setAccountPlace", expect.anything());
  });

  it("asks on the card, by the account's own name, for any other caller", async () => {
    expect(await run(false)).toMatchObject({ status: "ok", asked: true });
    expect(mocks.askForAccess.mock.calls[0]?.[0]).toMatchObject({ change: { label: "ChatGPT (Pat Work)" } });
    expect(mocks.askForAccess.mock.calls[0]?.[0].change).not.toHaveProperty("endsTrial");
  });

  it.each([
    [true, "how it bills, a typical cost and its terms, and says that switching Chat on ends their"],
    [false, "how it bills and its terms, and says that switching Chat on ends their"],
  ])("tells the agent of a typical cost only where the card shows one (can bill: %s)", async (bills, said) => {
    chatEndsTrial = true;
    canBill = bills;
    const answer = (await run(false)) as { note?: string; terms?: { costs: string[] } };
    expect(answer.terms?.costs).not.toEqual([]);
    expect(answer.note).toContain(`will be used for, ${said} Player One free trial, with Allow and Not now.`);
  });

  it("puts on the card that switching chat on ends the free trial", async () => {
    chatEndsTrial = true;
    await run(false);
    const asked = mocks.askForAccess.mock.calls[0]?.[0] as { change: Record<string, unknown> } | undefined;
    const change = asked?.change ?? {};
    expect(change.endsTrial).toBe(true);
    expect(normalizePermissionRequestChange(change)).toMatchObject({ ok: true, change: { endsTrial: true } });
    expect(
      normalizePermissionRequestChange({ ...change, routingKind: "embedding", routingKinds: ["embedding"] }).ok,
    ).toBe(false);
  });
});
