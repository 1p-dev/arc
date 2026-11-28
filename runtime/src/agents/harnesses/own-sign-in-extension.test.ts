import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ownSignInAccountRefusal } from "../../acp/control-plane/own-sign-in-account.js";
import {
  isMachineSignInProvider,
  machineSignInHarnessOfProvider,
  machineSignInProviderOfHarness,
  nodeIdOfMachineSignInProfile,
  registerMachineSignInProvider,
  unregisterMachineSignInProvider,
} from "../../canon/machine-sign-in.js";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  resetProviderRuntimeHookCacheForTest,
  resolveProviderCliProjectionHarnessForProviderWithPlugin,
} from "../../plugins/provider-runtime.js";
import { resolveAllSignInPluginScope } from "../../plugins/providers.js";
import { agentUseProviderFacts } from "../auth-profiles/agent-use.js";
import { parseMachineSignInCredential } from "../auth-profiles/machine-sign-in-credential.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import {
  hasCanonicalCliCredentialFile,
  provisionCliFromCanonical,
  resolveCanonicalCliHarness,
} from "../claude-cli-provision.js";
import { machineSignInLine } from "../tools/providers-machine-sign-in.js";
import { harnessSignIn, harnessSignInForProvider } from "./sign-in.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function writeCustomPlugin(params: {
  id: string;
  providers: string[];
  providerSignIn?: Record<string, unknown>;
  providerAgentUse?: Record<string, unknown>;
  code: string;
}): string {
  const dir = makeTempDir(`ext-${params.id}-`);
  fs.writeFileSync(
    path.join(dir, "1p.plugin.json"),
    JSON.stringify(
      {
        id: params.id,
        providers: params.providers,
        ...(params.providerSignIn ? { providerSignIn: params.providerSignIn } : {}),
        ...(params.providerAgentUse ? { providerAgentUse: params.providerAgentUse } : {}),
        configSchema: { type: "object", additionalProperties: false, properties: {} },
      },
      null,
      2,
    ),
    "utf8",
  );
  fs.writeFileSync(path.join(dir, "index.mjs"), params.code, "utf8");
  return dir;
}

beforeAll(() => {
  resetProviderRuntimeHookCacheForTest();
});

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

afterAll(() => {
  resetProviderRuntimeHookCacheForTest();
});

describe("manifest-first boot isolation", () => {
  it("does not include standalone google-antigravity in the general sign-in warmup scope", () => {
    const scope = resolveAllSignInPluginScope();
    expect(scope?.pluginIds ?? []).not.toContain("google-antigravity");
    expect(scope?.bundledIds ?? []).not.toContain("google-antigravity");
  });
});

describe("bundled plugins-off parity (Antigravity, Claude, Codex)", () => {
  const DISABLED_CONFIGS: Array<[string, PlayerOneConfig]> = [
    ["plugins.enabled: false", { plugins: { enabled: false } }],
    [
      "per-plugin entries disabled",
      {
        plugins: {
          entries: {
            "google-antigravity": { enabled: false },
            anthropic: { enabled: false },
            openai: { enabled: false },
          },
        },
      },
    ],
    [
      "plugins.deny",
      {
        plugins: {
          deny: ["google-antigravity", "anthropic", "openai"],
        },
      },
    ],
  ];

  it.each(DISABLED_CONFIGS)("keeps Antigravity own sign-in and agentUse facts active under %s", (_label, config) => {
    const hook = harnessSignIn("antigravity", { config });
    expect(hook).toBeDefined();
    expect(hook?.provider).toBe("google-antigravity");
    expect(hook?.expiredRefusalPrefix).toBe("the Google sign-in of");
    expect(hook?.capabilities).toEqual({
      steer: { mode: "session-prompt", cutsToolCalls: false },
    });
    expect(hook?.agentUseSwitch).toEqual({ default: "off" });
    expect(agentUseProviderFacts("google-antigravity", { config })).toMatchObject({ default: "off" });
  });

  it.each(DISABLED_CONFIGS)("keeps Claude Code CLI projection active under %s", async (_label, cfg) => {
    const homeDir = makeTempDir("claude-off-");
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:default": {
          type: "oauth",
          provider: "anthropic",
          access: "claude-off-acc",
          refresh: "claude-off-ref",
          expires: Date.now() + 3_600_000,
        },
      },
    };
    expect(resolveCanonicalCliHarness("claude", { cfg })).toBe("claude");
    expect(resolveProviderCliProjectionHarnessForProviderWithPlugin({ provider: "anthropic", config: cfg })).toBe(
      "claude",
    );
    const res = await provisionCliFromCanonical("claude", { cfg, store, homeDir });
    expect(res.provisioned).toBe(true);
    expect(hasCanonicalCliCredentialFile("claude", { cfg, homeDir })).toBe(true);
  });

  it.each(DISABLED_CONFIGS)("keeps Codex CLI projection active under %s", async (_label, cfg) => {
    const homeDir = makeTempDir("codex-off-");
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai-codex:default": {
          type: "oauth",
          provider: "openai-codex",
          access: "codex-off-acc",
          refresh: "codex-off-ref",
          expires: Date.now() + 3_600_000,
        },
      },
    };
    expect(resolveCanonicalCliHarness("codex", { cfg })).toBe("codex");
    expect(resolveProviderCliProjectionHarnessForProviderWithPlugin({ provider: "openai-codex", config: cfg })).toBe(
      "codex",
    );
    const res = await provisionCliFromCanonical("codex", { cfg, store, homeDir });
    expect(res.provisioned).toBe(true);
    expect(hasCanonicalCliCredentialFile("codex", { cfg, homeDir })).toBe(true);
  });
});

describe("custom non-Antigravity own-sign-in extension", () => {
  function createCustomHarnessSignInPlugin() {
    return writeCustomPlugin({
      id: "acme-own-signin",
      providers: ["acme-cli-signin"],
      providerSignIn: { "acme-cli-signin": { harnessSignIn: "acme" } },
      providerAgentUse: {
        "acme-cli-signin": {
          default: "on",
          note: "Acme CLI uses its computer login.",
        },
      },
      code: `
export default {
  id: "acme-own-signin",
  name: "Acme Own Sign-In",
  register(api) {
    api.registerProvider({
      id: "acme-cli-signin",
      label: "Acme CLI",
      auth: [],
      agentUseSwitch: {
        default: "on",
        note: "Acme CLI uses its computer login.",
      },
      harnessSignIn: {
        harness: "acme",
        accountWords: "Acme CLI account",
        expiredRefusalPrefix: "the Acme login of",
        agentUseSwitch: {
          default: "on",
          note: "Acme CLI uses its computer login.",
        },
        capabilities: {
          contextFill: true,
          compaction: "on-demand",
          steer: { mode: "session-prompt", cutsToolCalls: true },
        },
        restingRefusal: () => undefined,
        watch: () => ({
          openFailed: () => {},
          turnFailed: () => {},
          turnSucceeded: () => {},
          details: () => ({}),
        }),
        usageEntries: () => [],
        setupOption: (h) => "Acme own sign-in for " + h.displayName,
        checkAccount: () => ({ id: "account", ok: true, says: "Acme signed in." }),
      },
    });
  },
};
`,
    });
  }

  it("loads a custom non-bundled harnessSignIn extension and exposes capabilities, agentUseSwitch, and machine sign-in validation", () => {
    const pluginDir = createCustomHarnessSignInPlugin();
    const config: PlayerOneConfig = {
      plugins: {
        enabled: true,
        load: { paths: [pluginDir] },
        entries: { "acme-own-signin": { enabled: true } },
      },
    };
    registerMachineSignInProvider("acme-cli-signin", "acme");
    try {
      expect(isMachineSignInProvider("acme-cli-signin")).toBe(true);
      expect(machineSignInHarnessOfProvider("acme-cli-signin")).toBe("acme");
      expect(machineSignInProviderOfHarness("acme")).toBe("acme-cli-signin");
      expect(nodeIdOfMachineSignInProfile("acme-cli-signin:node-1")).toBe("node-1");

      // Accepts the registered custom provider and still rejects routable providers like "google".
      expect(
        parseMachineSignInCredential({
          type: "machine",
          provider: "acme-cli-signin",
          nodeId: "node-1",
          status: "signed-in",
          statusAt: 1000,
        }),
      ).toMatchObject({ type: "machine", provider: "acme-cli-signin", nodeId: "node-1" });
      expect(
        parseMachineSignInCredential({
          type: "machine",
          provider: "google",
          nodeId: "node-1",
          status: "signed-in",
          statusAt: 1000,
        }),
      ).toBeUndefined();

      const hook = harnessSignIn("acme", { config });
      expect(hook).toBeDefined();
      expect(hook?.provider).toBe("acme-cli-signin");
      expect(hook?.capabilities).toEqual({
        contextFill: true,
        compaction: "on-demand",
        steer: { mode: "session-prompt", cutsToolCalls: true },
      });
      expect(harnessSignInForProvider("acme-cli-signin", { config })?.accountWords).toBe("Acme CLI account");
      expect(agentUseProviderFacts("acme-cli-signin", { config })).toEqual({
        default: "on",
        note: "Acme CLI uses its computer login.",
      });
      expect(
        ownSignInAccountRefusal({
          harness: "Acme CLI",
          facts: {
            profileId: "acme-cli-signin:node-1",
            accountWords: hook!.accountWords,
            expiredRefusalPrefix: hook!.expiredRefusalPrefix,
            setupSkill: "acme-setup",
            computerName: "lab",
            account: { status: "expired", parked: false, removed: false },
          },
          now: 2000,
        }),
      ).toContain("the Acme login of its Acme CLI account on lab (acme-cli-signin:node-1) has expired.");
      expect(
        machineSignInLine({
          provider: "acme-cli-signin",
          machineSignIn: {
            nodeId: "node-1",
            computerName: "lab",
            status: "signed-in",
            onlyHarness: "acme",
          },
        }),
      ).toContain("signed in on lab.");
    } finally {
      unregisterMachineSignInProvider("acme-cli-signin");
    }
  });

  it("refuses a disabled non-bundled harnessSignIn plugin", () => {
    const pluginDir = createCustomHarnessSignInPlugin();
    const disabledByEntry: PlayerOneConfig = {
      plugins: {
        enabled: true,
        load: { paths: [pluginDir] },
        entries: { "acme-own-signin": { enabled: false } },
      },
    };
    const disabledGlobally: PlayerOneConfig = {
      plugins: {
        enabled: false,
        load: { paths: [pluginDir] },
      },
    };
    expect(harnessSignIn("acme", { config: disabledByEntry })).toBeUndefined();
    expect(harnessSignIn("acme", { config: disabledGlobally })).toBeUndefined();
  });
});

describe("custom non-bundled cliProjection extension", () => {
  function createCustomCliProjectionPlugin() {
    return writeCustomPlugin({
      id: "acme-cli-proj",
      providers: ["acme-oauth"],
      providerSignIn: { "acme-oauth": { cliProjection: ["acme-cli"] } },
      code: `
export default {
  id: "acme-cli-proj",
  name: "Acme CLI Projection",
  register(api) {
    api.registerProvider({
      id: "acme-oauth",
      label: "Acme OAuth",
      auth: [],
      cliProjection: {
        harness: "acme-cli",
        homeName: ".acme",
        stateName: "acme",
        hasCredentialFile: (ctx) => {
          const raw = ctx.readJson(ctx.resolvePath(".acme/login.json"));
          return Boolean(raw && typeof raw === "object" && typeof raw.token === "string" && raw.token.length > 0);
        },
        projectCredential: (ctx) => {
          const realPath = ctx.resolveRealPath(".acme/login.json");
          ctx.writeJsonAtomic(realPath, { token: ctx.credential.access, refresh: ctx.credential.refresh }); // secret-scan-ok: test fixture
          return { provisioned: true, path: realPath };
        },
      },
    });
  },
};
`,
    });
  }

  it("projects credentials for a custom non-bundled cliProjection extension", async () => {
    const pluginDir = createCustomCliProjectionPlugin();
    const homeDir = makeTempDir("acme-cli-home-");
    const cfg: PlayerOneConfig = {
      plugins: {
        enabled: true,
        load: { paths: [pluginDir] },
        entries: { "acme-cli-proj": { enabled: true } },
      },
    };
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "acme-oauth:default": {
          type: "oauth",
          provider: "acme-oauth",
          access: "acme-access-1",
          refresh: "acme-refresh-1",
          expires: Date.now() + 3_600_000,
        },
      },
    };
    expect(resolveCanonicalCliHarness("acme-cli", { cfg })).toBe("acme-cli");
    expect(resolveProviderCliProjectionHarnessForProviderWithPlugin({ provider: "acme-oauth", config: cfg })).toBe(
      "acme-cli",
    );
    const result = await provisionCliFromCanonical("acme-cli", { cfg, store, homeDir });
    expect(result.provisioned).toBe(true);
    expect(hasCanonicalCliCredentialFile("acme-cli", { cfg, homeDir })).toBe(true);
    const written = JSON.parse(fs.readFileSync(path.join(homeDir, ".acme", "login.json"), "utf8")) as {
      token: string;
      refresh: string;
    };
    expect(written).toEqual({ token: "acme-access-1", refresh: "acme-refresh-1" });
  });

  it("refuses a disabled non-bundled cliProjection plugin", async () => {
    const pluginDir = createCustomCliProjectionPlugin();
    const homeDir = makeTempDir("acme-cli-disabled-");
    const cfg: PlayerOneConfig = {
      plugins: {
        enabled: true,
        load: { paths: [pluginDir] },
        entries: { "acme-cli-proj": { enabled: false } },
      },
    };
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "acme-oauth:default": {
          type: "oauth",
          provider: "acme-oauth",
          access: "acme-access-1",
          refresh: "acme-refresh-1",
          expires: Date.now() + 3_600_000,
        },
      },
    };
    const result = await provisionCliFromCanonical("acme-cli", { cfg, store, homeDir });
    expect(result).toEqual({ provisioned: false, reason: "no_oauth_profile" });
    expect(hasCanonicalCliCredentialFile("acme-cli", { cfg, homeDir })).toBe(false);
  });
});
