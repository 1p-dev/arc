import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { ProviderRecord } from "../../agents/providers/store.js";
const vaultRead = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => ({ ok: false as const, code: "locked" as const, message: "x" })),
);
vi.mock("./vault-key.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./vault-key.js")>()),
  readRouterManagementKeySecret: vaultRead,
}));

import {
  ROUTER_DECLARATION_READ_PURPOSE,
  resolveRouterManagementUsageKey,
  ROUTER_USAGE_READ_PURPOSE,
} from "./usage-key.js";
import type { RouterVaultReadResult } from "./vault-key.js";

const MANAGEMENT_KEY = "test-management-key"; // secret-scan-ok: inert fixture

function row(overrides: Partial<ProviderRecord>): ProviderRecord {
  return {
    id: "cliproxy",
    type: "cliproxy",
    baseUrl: "https://router.example.test/v1",
    enabled: true,
    discovery: true,
    position: 0,
    meta: { routerPanel: { managementKeyVaultItemId: "vault-item-1" } },
    ...overrides,
  };
}

const KEY_READ: RouterVaultReadResult = { ok: true, secret: MANAGEMENT_KEY }; // secret-scan-ok: inert fixture
const readsTheKey = async (): Promise<RouterVaultReadResult> => KEY_READ;

function deps(
  record: ProviderRecord | undefined,
  read: (itemId: string) => Promise<RouterVaultReadResult> = readsTheKey,
) {
  return { getProvider: (id: string) => (record && record.id === id ? record : undefined), readManagementKey: read };
}

describe("the router's management key for its usage read", () => {
  it("reads the linked item and gives the root of the row it was linked on", async () => {
    const read = vi.fn(async () => ({ ok: true as const, secret: MANAGEMENT_KEY })); // secret-scan-ok: inert fixture
    await expect(resolveRouterManagementUsageKey("cliproxy", deps(row({}), read))).resolves.toEqual({
      ok: true,
      secret: MANAGEMENT_KEY, // secret-scan-ok: inert fixture
      routerRoot: "https://router.example.test",
    });
    expect(read).toHaveBeenCalledWith("vault-item-1");
  });

  it("is not linked, and reads nothing, without a key, for a disabled row, another router type or no root", async () => {
    for (const record of [
      row({ meta: undefined }),
      row({ enabled: false }),
      row({ type: "openai_compat", id: "other" }),
      row({ baseUrl: undefined }),
      row({ baseUrl: "https://router.example.test/v1?x=1" }),
      undefined,
    ]) {
      const read = vi.fn(async () => ({ ok: true as const, secret: MANAGEMENT_KEY })); // secret-scan-ok: inert fixture
      await expect(resolveRouterManagementUsageKey(record?.id ?? "cliproxy", deps(record, read))).resolves.toEqual({
        ok: false,
        linked: false,
      });
      expect(read).not.toHaveBeenCalled();
    }
  });

  it("tells the Vault's audit it's a usage read, not a panel request", async () => {
    vaultRead.mockClear();
    await resolveRouterManagementUsageKey("cliproxy", {
      getProvider: (id) => (id === "cliproxy" ? row({}) : undefined),
    });
    expect(vaultRead).toHaveBeenCalledWith("vault-item-1", { purpose: ROUTER_USAGE_READ_PURPOSE });
    expect(ROUTER_USAGE_READ_PURPOSE).toMatch(/usage/u);
    expect(ROUTER_USAGE_READ_PURPOSE).not.toMatch(/UI request/u);
  });

  it("tells the Vault's audit when it's the declaration read instead", async () => {
    vaultRead.mockClear();
    await resolveRouterManagementUsageKey("cliproxy", {
      purpose: ROUTER_DECLARATION_READ_PURPOSE,
      getProvider: (id) => (id === "cliproxy" ? row({}) : undefined),
    });
    expect(vaultRead).toHaveBeenCalledWith("vault-item-1", { purpose: ROUTER_DECLARATION_READ_PURPOSE });
    expect(ROUTER_DECLARATION_READ_PURPOSE).not.toMatch(/UI request|usage/u);
  });

  it("says why when the linked key can't be read", async () => {
    const read = vi.fn(async () => ({ ok: false as const, code: "locked" as const, message: "Vault is locked." }));
    await expect(resolveRouterManagementUsageKey("cliproxy", deps(row({}), read))).resolves.toEqual({
      ok: false,
      linked: true,
      message: "Vault is locked.",
    });
  });
});

describe("the management key leaves core only for the panel proxy and the two management reads", () => {
  const runtimeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

  function sourceFiles(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        return entry.name === "node_modules" ? [] : sourceFiles(full);
      }
      return /\.(ts|mts|js|mjs)$/u.test(entry.name) && !/\.test\./u.test(entry.name) ? [full] : [];
    });
  }

  // client-key.ts reads it to add or remove a client key Arc made (connect_router, T-ed83194ae649), and sends it to the
  // router root alone; the agent tool hands over the item's id, never the value.
  it("only vault-key.ts, proxy.ts, usage-key.ts and client-key.ts touch readRouterManagementKeySecret", () => {
    const users = [...sourceFiles(path.join(runtimeRoot, "src")), ...sourceFiles(path.join(runtimeRoot, "extensions"))]
      .filter((file) => fs.readFileSync(file, "utf8").includes("readRouterManagementKeySecret"))
      .map((file) => path.relative(runtimeRoot, file).split(path.sep).join("/"))
      .toSorted();
    expect(users).toEqual([
      "src/gateway/router-panel/client-key.ts",
      "src/gateway/router-panel/proxy.ts",
      "src/gateway/router-panel/usage-key.ts",
      "src/gateway/router-panel/vault-key.ts",
    ]);
  });

  it("only the usage auth resolver, the declaration read and the naming run read the key, and only they hand it on", () => {
    const users = sourceFiles(path.join(runtimeRoot, "src"))
      .filter((file) => /resolveRouterManagementUsageKey\b/u.test(fs.readFileSync(file, "utf8")))
      .map((file) => path.relative(runtimeRoot, file).split(path.sep).join("/"))
      .toSorted();
    expect(users).toEqual([
      "src/agents/providers/router-account-naming.ts",
      "src/agents/providers/router-management-read.ts",
      "src/gateway/router-panel/usage-key.ts",
      "src/infra/provider-usage.auth.ts",
    ]);
    const handers = sourceFiles(path.join(runtimeRoot, "src"))
      .filter((file) => /routerRoot: router\.routerRoot/u.test(fs.readFileSync(file, "utf8")))
      .map((file) => path.relative(runtimeRoot, file).split(path.sep).join("/"));
    expect(handers).toEqual(["src/infra/provider-usage.load.ts"]);
    // The usage auth, the declaration read and the naming run (A-1201-12) pass the key's root on; the declaration read
    // and the naming run only to the bundled owner's own hooks.
    const rootHanders = sourceFiles(path.join(runtimeRoot, "src"))
      .filter((file) => /routerRoot: key\.routerRoot/u.test(fs.readFileSync(file, "utf8")))
      .map((file) => path.relative(runtimeRoot, file).split(path.sep).join("/"))
      .toSorted();
    expect(rootHanders).toEqual([
      "src/agents/providers/router-account-naming.ts",
      "src/agents/providers/router-management-read.ts",
      "src/infra/provider-usage.auth.ts",
    ]);
    const readHookCallers = sourceFiles(path.join(runtimeRoot, "src"))
      .filter((file) => /\.readRouterManagement\?\.\(/u.test(fs.readFileSync(file, "utf8")))
      .map((file) => path.relative(runtimeRoot, file).split(path.sep).join("/"));
    expect(readHookCallers).toEqual(["src/plugins/provider-runtime.ts"]);
    // The one management write (A-1201-12): only provider-runtime calls the bundled owner's naming hook, and only the
    // naming run asks it to; extensions included, with or without `?.` (review-773 P3-3).
    const writeHookCallers = [
      ...sourceFiles(path.join(runtimeRoot, "src")),
      ...sourceFiles(path.join(runtimeRoot, "extensions")),
    ]
      .filter((file) => /\.assignRouterAccountPrefixes(?:\?\.)?\(/u.test(fs.readFileSync(file, "utf8")))
      .map((file) => path.relative(runtimeRoot, file).split(path.sep).join("/"));
    expect(writeHookCallers).toEqual(["src/plugins/provider-runtime.ts"]);
    const writeCallers = sourceFiles(path.join(runtimeRoot, "src"))
      .filter((file) => /assignRouterAccountPrefixesWithPlugin\b/u.test(fs.readFileSync(file, "utf8")))
      .map((file) => path.relative(runtimeRoot, file).split(path.sep).join("/"))
      .toSorted();
    expect(writeCallers).toEqual(["src/agents/providers/router-account-naming.ts", "src/plugins/provider-runtime.ts"]);
    // Only the three confirmed triggers and the consent-checked adapter Name job start a naming run.
    const runStarters = [
      ...sourceFiles(path.join(runtimeRoot, "src")),
      ...sourceFiles(path.join(runtimeRoot, "extensions")),
    ]
      .filter((file) => /\bnameRouterAccounts\b/u.test(fs.readFileSync(file, "utf8")))
      .map((file) => path.relative(runtimeRoot, file).split(path.sep).join("/"))
      .toSorted();
    expect(runStarters).toEqual([
      "src/agents/providers/router-account-naming.runtime.ts",
      "src/agents/providers/router-account-naming.ts",
      "src/agents/providers/router-accounts/name.runtime.ts",
      "src/agents/providers/router-accounts/name.ts",
      "src/agents/tools/providers-connect-router.ts",
      "src/agents/tools/providers-name-router-accounts.ts",
      "src/gateway/router-panel/rpc.ts",
    ]);
    // Automatic naming runs ONLY after discovery's router management read — never on page load or panel status.
    const autoNameCallers = [
      ...sourceFiles(path.join(runtimeRoot, "src")),
      ...sourceFiles(path.join(runtimeRoot, "extensions")),
    ]
      .filter((file) => /\bautoNameRouterAccountsAfterRead\b/u.test(fs.readFileSync(file, "utf8")))
      .map((file) => path.relative(runtimeRoot, file).split(path.sep).join("/"))
      .toSorted();
    expect(autoNameCallers).toEqual([
      "src/agents/providers/discovery-cache.ts",
      "src/agents/providers/router-accounts/name.runtime.ts",
      "src/agents/providers/router-accounts/name.ts",
    ]);
    // Only confirmed operator triggers grant naming consent — never discovery, auto-naming, or unconfirmed key linking.
    const consentGranters = [
      ...sourceFiles(path.join(runtimeRoot, "src")),
      ...sourceFiles(path.join(runtimeRoot, "extensions")),
    ]
      .filter((file) => /\b(?:grantConsent|grantNamingConsent)\b/u.test(fs.readFileSync(file, "utf8")))
      .map((file) => path.relative(runtimeRoot, file).split(path.sep).join("/"))
      .toSorted();
    expect(consentGranters).toEqual([
      "src/agents/providers/router-account-naming.ts",
      "src/agents/tools/providers-connect-router.ts",
      "src/agents/tools/providers-name-router-accounts.ts",
      "src/gateway/router-panel/link.ts",
      "src/gateway/router-panel/rpc.ts",
    ]);
  });
});
