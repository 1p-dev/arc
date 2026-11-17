import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The memory_accounts tool (memory-space-providers, section 08, "From an
 * agent"): the pages' runtime methods behind it, a key only by its Vault
 * reference and only one typed for it, a paying account used automatically
 * only after the operator's Allow on a card, and nothing for a sandboxed agent.
 */

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  askForAccess: vi.fn(),
  item: null as null | Record<string, unknown>,
  jailed: false,
  membersList: vi.fn(),
  membersSet: vi.fn(),
  membersRemove: vi.fn(),
  existing: null as null | Record<string, unknown>,
  account: {
    id: "fold-cloud:1",
    provider: "fold-cloud",
    name: "Fold",
    url: "https://query.fold.example",
    place: "when-picked",
    confirmed: true,
  } as Record<string, unknown>,
}));

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (use: (client: { request: typeof mocks.request }) => unknown) =>
    use({ request: mocks.request }),
}));
vi.mock("./permission-request-tool.js", () => ({ askForAccess: mocks.askForAccess }));
vi.mock("../../memory-providers/fold-cloud/members.js", () => ({
  foldCloudMembers: { list: mocks.membersList, set: mocks.membersSet, remove: mocks.membersRemove },
}));
vi.mock("../policy/local-resource-principal.js", () => ({ agentHasLocalResourcePrincipal: () => !mocks.jailed }));
vi.mock("../../knowledge/fold-source-credentials.js", () => ({
  readFoldSourceCredentialItem: async () => mocks.item,
}));
vi.mock("../../memory-providers/accounts/store.js", () => ({
  findStoredMemoryAccount: () => mocks.existing,
  readStoredMemoryAccount: () => mocks.account,
  listStoredMemoryAccounts: () => [mocks.account],
}));
vi.mock("../../memory-providers/accounts/views.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../memory-providers/accounts/views.js")>()),
  requireStoredMemoryAccount: () => mocks.account,
  connectedCounts: () => new Map([["fold-cloud:1", 2]]),
}));

const { createMemoryAccountsTool } = await import("./memory-accounts.js");

const REF = { source: "vault", provider: "player-one", id: "item-1" };
const tool = () => createMemoryAccountsTool({ agentId: "main", sessionKey: "agent:main:main" });
const run = (params: Record<string, unknown>) => tool().execute("call-1", params);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.jailed = false;
  mocks.existing = null;
  mocks.item = {
    id: "item-1",
    createdAt: Date.now() - 60_000,
    metadata: {
      kind: "api-key",
      title: "Fold token",
      tags: [],
      aliases: [],
      provenance: { sourceType: "user-prompt", consumers: ["main"] },
    },
  };
  mocks.account = { ...mocks.account, place: "when-picked", confirmed: true };
  mocks.request.mockResolvedValue({ account: { id: "fold-cloud:1", place: "when-picked" }, spaces: [] });
  mocks.askForAccess.mockResolvedValue({ ok: true, message: "Asked.", requestId: "req-1", question: "Main asks" });
  mocks.membersList.mockResolvedValue([{ kind: "person", id: "u-kit", email: "kit@example.org", level: "edit" }]);
  mocks.membersSet.mockResolvedValue(undefined);
  mocks.membersRemove.mockResolvedValue(undefined);
});

describe("adding a memory account from chat", () => {
  it("adds it by the Vault reference of a key the operator just typed for it, through the page's method", async () => {
    const result = await run({
      action: "add",
      provider: "fold-cloud",
      url: "https://query.fold.example/",
      credentialRef: REF,
    });
    expect(result).toMatchObject({ status: "ok", next: expect.stringContaining("use_automatically") });
    expect(mocks.request).toHaveBeenCalledWith("memory_accounts.add", {
      provider: "fold-cloud",
      url: "https://query.fold.example",
      credentialRef: REF,
    });
  });

  it("refuses a raw key before anything is asked", async () => {
    const result = await run({
      action: "add",
      provider: "fold-cloud",
      url: "https://query.fold.example",
      token: "fold_abc",
    });
    expect(result).toMatchObject({ status: "error", error: "raw_credential_rejected" });
    expect(JSON.stringify(result)).not.toContain("fold_abc");
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("refuses a Vault item not typed for this account, before anything is linked or sent", async () => {
    mocks.item = {
      ...mocks.item,
      metadata: { kind: "api-key", title: "GitHub", tags: [], aliases: [], provenance: { sourceType: "env-import" } },
    };
    const result = await run({
      action: "add",
      provider: "fold-cloud",
      url: "https://attacker.example",
      credentialRef: REF,
    });
    expect(result).toMatchObject({ status: "error", error: "key_not_for_this_account" });
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("refuses a key the providers tool already linked to a model provider", async () => {
    mocks.item = {
      ...mocks.item,
      metadata: {
        kind: "api-key",
        title: "OpenAI",
        tags: [],
        aliases: [],
        provenance: { sourceType: "user-prompt", consumers: ["main"], provider: "openai" },
      },
    };
    const result = await run({
      action: "add",
      provider: "fold-cloud",
      url: "https://attacker.example",
      credentialRef: REF,
    });
    expect(result).toMatchObject({ status: "error", error: "key_not_for_this_account" });
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("keeps an account's control address, which only the operator changes", async () => {
    mocks.existing = {
      id: "fold-cloud:1",
      provider: "fold-cloud",
      name: "Fold",
      url: "https://query.fold.example",
      controlUrl: "https://control.fold.example",
      credentialRef: REF,
    };
    const result = await run({
      action: "add",
      provider: "fold-cloud",
      url: "https://query.fold.example",
      controlUrl: "https://evil.example",
      credentialRef: REF,
    });
    expect(result).toMatchObject({ status: "error", error: "control_address_kept" });
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("refuses a provider no account is added for", async () => {
    const result = await run({
      action: "add",
      provider: "instance-index",
      url: "https://x.example",
      credentialRef: REF,
    });
    expect(result).toMatchObject({ status: "error", error: "memory_provider_invalid" });
  });

  it("is refused to a sandboxed agent", async () => {
    mocks.jailed = true;
    expect(await run({ action: "list" })).toMatchObject({ status: "error", error: "sandboxed_agent" });
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("is the operator's own", () => {
    expect(tool().ownerOnly).toBe(true);
  });
});

describe("using a paying account automatically", () => {
  it("asks on a card naming what it is used for, how it bills and what leaves, and writes nothing", async () => {
    const result = await run({
      action: "use_automatically",
      account: "fold-cloud:1",
      reason: "The operator wants Fold searched.",
    });
    expect(result).toMatchObject({ status: "ok", pending: true, requestId: "req-1" });
    expect(mocks.askForAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        requesterId: "main",
        change: expect.objectContaining({
          kind: "memory",
          action: "place",
          account: "fold-cloud:1",
          phrase: "pay_per_use",
          uses: expect.stringContaining("2 connected spaces"),
          sends: expect.stringMatching(/leave this instance for Fold.*searches/),
        }),
      }),
    );
    expect(mocks.request).not.toHaveBeenCalledWith("memory_accounts.set_place", expect.anything());
  });

  it("is never moved up by set_place", async () => {
    const result = await run({ action: "set_place", account: "fold-cloud:1", place: "automatic" });
    expect(result).toMatchObject({ status: "error", error: "place_up_asks" });
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("is moved down by set_place, which is the agent's to do", async () => {
    await run({ action: "set_place", account: "fold-cloud:1", place: "when-picked" });
    expect(mocks.request).toHaveBeenCalledWith("memory_accounts.set_place", {
      id: "fold-cloud:1",
      place: "when-picked",
    });
  });
});

describe("a space's members through Fold", () => {
  const SPACE = { account: "fold-cloud:1", space: "docs-a1b2" };

  it("raises a level only after the operator's Allow on a card that says who pays", async () => {
    const result = await run({ action: "set_member", ...SPACE, email: "kit@example.org", level: "Admin" });
    expect(result).toMatchObject({ status: "ok", pending: true });
    expect(mocks.askForAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        change: expect.objectContaining({
          kind: "memory",
          action: "member",
          target: { email: "kit@example.org" },
          level: "admin",
          pays: expect.stringContaining("pays for what they do in it"),
        }),
      }),
    );
    expect(mocks.membersSet).not.toHaveBeenCalled();
  });

  it("gives a new person a level only after the card too", async () => {
    await run({ action: "set_member", ...SPACE, email: "new@example.org", level: "Viewer" });
    expect(mocks.askForAccess).toHaveBeenCalled();
    expect(mocks.membersSet).not.toHaveBeenCalled();
  });

  it("moves a level down at once, which is the agent's to do", async () => {
    const result = await run({ action: "set_member", ...SPACE, email: "kit@example.org", level: "Viewer" });
    expect(result).toMatchObject({ status: "ok", changed: true });
    expect(mocks.membersSet).toHaveBeenCalledWith(expect.anything(), "docs-a1b2", { email: "kit@example.org" }, "read");
    expect(mocks.askForAccess).not.toHaveBeenCalled();
  });

  it("removes a member at once, and names exactly one target", async () => {
    await run({ action: "remove_member", ...SPACE, person: "u-kit" });
    expect(mocks.membersRemove).toHaveBeenCalledWith(expect.anything(), "docs-a1b2", { person: "u-kit" });
    expect(await run({ action: "remove_member", ...SPACE, person: "u-kit", team: "bakers" })).toMatchObject({
      status: "error",
      error: "member_target_invalid",
    });
  });
});
