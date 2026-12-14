import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarnessCliInstaller, harnessSessionsRunCli } from "../../agents/harnesses/cli-install.js";
import {
  HARNESS_ENDPOINT_KEY_ENV,
  HARNESSES,
  harnessAllowsVaultBinding,
  harnessRunsOnOwnSignIn,
} from "../../canon/harnesses/index.js";
import { holdHarnessSessionKey, resetHarnessSessionKeysForTests } from "../../seat-keys/harness-session-registry.js";
import { harnessAdapterLaunch } from "./launch.js";
import type { HarnessSessionPlan, LiveSessionDeps } from "./live-session.js";
import { HARNESS_SESSION_TAG_ENV, readHarnessSessionFacts } from "./session-facts.js";
import { prepareHarnessOpen } from "./session-open-plan.js";

/**
 * Antigravity CLI on the person's own sign-in (Frank, 26 Nov 2026): its process is given no endpoint, no endpoint key
 * and no home of Arc's, it starts as exactly `agy acp --disable-telemetry`, nothing installs it here, no Vault binding
 * signs it in, and Arc's client never opens it on this installation.
 */

const SESSION = "agent:agy-code:acp:44444444-4444-4444-8444-444444444444";
const antigravity = HARNESSES.antigravity;

/** Every variable that would point a Google harness at Arc's endpoint, or move its home. */
const ENDPOINT_NAMES = [
  "GOOGLE_GEMINI_BASE_URL",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GEMINI_MODEL",
  "GEMINI_CLI_HOME",
  "GEMINI_CLI_SYSTEM_SETTINGS_PATH",
  HARNESS_ENDPOINT_KEY_ENV,
];

function holdStrayKey(harness: string): void {
  holdHarnessSessionKey({
    keyId: "ak_stray",
    sessionKey: SESSION,
    harness,
    access: {
      token: "ek_stray_token_value", // secret-scan-ok: a test fixture
      endpoints: { openai: "http://127.0.0.1:1/proxy/openai/v1" },
      models: { main: "gpt-6.2-sol", provider: "openai-codex", served: [{ id: "gpt-6.2-sol", names: {} }] },
    },
  });
}

const facts = (definition = antigravity, remote = false) =>
  readHarnessSessionFacts({
    sessionKey: SESSION,
    definition,
    cwd: "/work",
    additionalDirectories: [],
    readOnly: false,
    mcpServers: [],
    reporting: { reporting: false, connectors: false },
    ...(remote
      ? {
          remote: {
            endpoints: { openai: "https://arc.example.com/proxy/openai/v1" },
            keyFiles: {},
            harnessesRoot: "/home/sam/.player-one/harnesses",
          },
        }
      : {}),
  });

afterEach(() => {
  resetHarnessSessionKeysForTests();
});

describe("Antigravity CLI's process environment", () => {
  it.each([false, true])(
    "carries no endpoint, key or home of Arc's, even with a stray endpoint key held (on a computer: %s)",
    (remote) => {
      holdStrayKey("antigravity");
      const read = facts(antigravity, remote);
      expect(Object.keys(read.facts.env)).toEqual([HARNESS_SESSION_TAG_ENV]);
      for (const name of ENDPOINT_NAMES) {
        expect(read.facts.env[name], name).toBeUndefined();
      }
      expect(JSON.stringify(read.facts)).not.toContain("ek_stray_token_value");
      expect(read.routed).toBe(false);
      expect(read.keyed).toBe(false);
      expect(read.endpointSettings).toBeUndefined();
    },
  );

  it("differs from Copilot CLI's, which the same held key does point at the endpoint", () => {
    holdStrayKey("copilot");
    const read = facts(HARNESSES.copilot);
    expect(read.keyed).toBe(true);
    expect(read.facts.env.COPILOT_PROVIDER_API_KEY).toBe("ek_stray_token_value");
  });

  it("is never signed in by a Vault binding, and has no endpoint and no home Arc moves", () => {
    expect(harnessAllowsVaultBinding("antigravity")).toBe(false);
    expect(harnessAllowsVaultBinding(" Antigravity ")).toBe(false);
    expect(antigravity.endpoint).toBeUndefined();
    expect(antigravity.settings).toEqual({});
    // Its account is the sign-in on each computer (`google-antigravity:<nodeId>`), which holds no secret.
    expect(antigravity.login).toEqual({ kind: "own-sign-in-on-machine", provider: "google-antigravity" });
  });

  it("is the only harness on its own sign-in", () => {
    expect(Object.keys(HARNESSES).filter((id) => harnessRunsOnOwnSignIn(id))).toEqual(["antigravity"]);
    expect(harnessRunsOnOwnSignIn("gemini")).toBe(false);
    expect(harnessRunsOnOwnSignIn(undefined)).toBe(false);
  });
});

describe("Antigravity CLI's launch", () => {
  it("is exactly agy acp --disable-telemetry, on its paired computer as the definition writes it", () => {
    expect(antigravity.acp.command).toBe("agy acp --disable-telemetry");
    const launch = harnessAdapterLaunch({
      definition: antigravity,
      cwd: "/home/sam/.player-one/agents/agy-code",
      onComputer: true,
    });
    expect(launch.command).toBe("agy");
    expect(launch.args).toEqual(["acp", "--disable-telemetry"]);
    expect(launch.args).not.toContain("--dangerously-skip-permissions");
    for (const name of ENDPOINT_NAMES) {
      expect(launch.env[name], name).toBeUndefined();
    }
  });
});

describe("Arc's client never opens Antigravity CLI on this installation", () => {
  const plan = (definition = antigravity) =>
    ({
      sessionKey: SESSION,
      definition,
      mode: "persistent",
      cwd: "/work",
      additionalDirectories: [],
      readOnly: false,
      mcpServers: [],
    }) as unknown as HarnessSessionPlan;
  const deps = () => ({ arcMcp: vi.fn() }) as unknown as LiveSessionDeps & { arcMcp: ReturnType<typeof vi.fn> };

  it("refuses it before anything starts, whatever the control plane decided", async () => {
    const d = deps();
    await expect(
      prepareHarnessOpen({ plan: plan(), deps: d, computerSide: undefined, arcMcp: undefined }),
    ).rejects.toThrow(/Antigravity CLI runs only on the paired computer .* never on this installation/u);
    expect(d.arcMcp).not.toHaveBeenCalled();
  });

  it("keeps refusing a keyless Copilot CLI here for the endpoint's reason", async () => {
    await expect(
      prepareHarnessOpen({ plan: plan(HARNESSES.copilot), deps: deps(), computerSide: undefined, arcMcp: undefined }),
    ).rejects.toThrow(/runs only through Arc's endpoint/u);
  });
});

describe("harness_setup for Antigravity CLI", () => {
  it("installs nothing: no npm run, its CLI not needed here", async () => {
    const npm = vi.fn(async () => ({ code: 0, timedOut: false }));
    const installer = createHarnessCliInstaller({ find: () => null, npm, prefix: () => "/tools", now: () => 0 });
    expect(harnessSessionsRunCli(antigravity)).toBe(false);
    expect(await installer.ensure(antigravity)).toEqual({ needed: false, path: null });
    expect(npm).not.toHaveBeenCalled();
    expect(antigravity.install).not.toHaveProperty("npmPackage");
  });
});
