import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfirmTokensForTest } from "../confirm/tokens.js";
import type { ProviderRecord } from "../providers/store.js";
import type { VirtualAccountAdapter, VirtualAccountSnapshot } from "../providers/virtual-account-adapter.js";
import { executeNameAdapterAccounts } from "./providers-name-adapter-accounts.js";

const FAKE_ADAPTER = { id: "my-router" } as VirtualAccountAdapter;

const RECORD: ProviderRecord = {
  id: "my-router",
  type: "my-router",
  baseUrl: "http://127.0.0.1:8317/v1",
  enabled: true,
  discovery: true,
  position: 0,
  meta: { routerPanel: { managementKeyVaultItemId: "vault-mgmt-1" } },
};

const UNNAMED_SNAPSHOT: VirtualAccountSnapshot = {
  provider: "anthropic",
  accountKind: "subscription",
  ref: "ref-1",
  servedModels: ["claude-sonnet-5-5"],
  servedKinds: ["chat"],
  label: "My Router",
  observedAt: 1_000,
};

const CTX = { sessionKey: "agent:main:main", runId: "run-1", agentId: "main" };

beforeEach(() => {
  clearConfirmTokensForTest();
});

describe("executeNameAdapterAccounts (generic VirtualAccountAdapter naming)", () => {
  it("refuses sandboxed sessions", async () => {
    const res = await executeNameAdapterAccounts({ provider: "my-router" }, { ...CTX, sandboxed: true });
    expect(res).toMatchObject({ status: "error", error: "sandboxed" });
  });

  it("refuses providers without a registered VirtualAccountAdapter", async () => {
    const res = await executeNameAdapterAccounts(
      { provider: "openai" },
      CTX,
      {
        getProvider: () => ({ ...RECORD, id: "openai", type: "openai" }),
        resolveAdapter: () => undefined,
      },
    );
    expect(res).toMatchObject({ status: "error", error: "not_router" });
  });

  it("issues a confirm token naming unnamed snapshot count and delegates to nameAccounts once confirmed", async () => {
    const nameAccounts = vi.fn(async () => ({
      ok: true as const,
      named: [{ ref: "ref-1", prefix: "a1" }],
      unverified: [],
      skipped: [],
      unknown: [],
    }));
    const deps = {
      getProvider: () => RECORD,
      resolveAdapter: () => FAKE_ADAPTER,
      getSnapshots: () => [UNNAMED_SNAPSHOT],
      nameAccounts,
      now: () => 1_000,
    };

    const first = (await executeNameAdapterAccounts({ provider: "my-router" }, CTX, deps)) as {
      status: string;
      error?: string;
      message?: string;
    };
    expect(first).toMatchObject({ status: "error", error: "confirm_required" });
    expect(String(first.message)).toContain("1 account has no name");
    const token = /confirm: "(confirm-[^"]+)"/.exec(String(first.message))?.[1];
    expect(token).toBeTruthy();

    const confirmed = await executeNameAdapterAccounts(
      { provider: "my-router", confirm: token, reason: "Operator asked to name router accounts" },
      CTX,
      deps,
    );
    expect(confirmed).toMatchObject({ status: "ok", provider: "my-router" });
    expect(nameAccounts).toHaveBeenCalledWith("my-router", { by: "agent:main" });
  });
});
