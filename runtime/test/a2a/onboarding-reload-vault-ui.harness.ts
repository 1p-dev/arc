/**
 * One full-boot fresh-install instance (onboarded: false) with a fake account
 * and a loopback scripted model, held up for Playwright (`ui/e2e/onboarding-reload-vault.spec.ts`).
 *
 * Follows `turn-on-card-ui.harness.ts`: Playwright owns the browser and this
 * child process owns the isolated runtime, writing a descriptor JSON and printing
 * one ready line on stdout. Stop with SIGINT/SIGTERM.
 *
 * No real credentials and no outbound provider calls:
 * - Model turns go only to the loopback `player-one-test-harness` server.
 * - One inert fake `openai` API-key profile is seeded so `OnboardingGate` sees
 *   `hasCredentials: true`, while `workspace-state.json` stays absent so
 *   `onboarding.status` reports `onboarded: false` (true fresh install).
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveTools } from "../../src/agents/tools/policy/agent-groups.js";
import { resolvePlayerOneCanonicalAuthDir } from "../../src/canon/paths.js";
import { ONBOARDING_SESSION_KEY } from "../../src/platform/onboarding-kickoff.js";
import { reserveHarnessProvider, routeDefaultToHarness, waitForResponsiveInstance } from "./harness-provider.js";
import { startPlayerOneInstance, waitForProvisionedAgent, type PlayerOneInstance } from "./player-one-instance.js";

const START_TIMEOUT_MS = 10 * 60 * 1000;
const FAKE_KEY = "inert-test-key-onboarding"; // secret-scan-ok: inert fixture
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const BOOTSTRAP_TEMPLATE_PATH = path.join(REPO_ROOT, "ops", "deploy", "templates", "BOOTSTRAP.md");

export type OnboardingReloadVaultDescriptor = {
  name: string;
  httpUrl: string;
  wsUrl: string;
  gatewayToken: string;
  harnessOrigin: string;
  onboardingSessionKey: string;
  logPath: string;
};

/** Give the instance a keyless local provider so OnboardingGate never blocks navigation. */
async function giveLocalProvider(instance: PlayerOneInstance): Promise<void> {
  const snapshot = await instance.rpc<{ hash?: string }>("config.get", {});
  await instance.rpc("config.patch", {
    raw: JSON.stringify({
      models: {
        providers: {
          ollama: { baseUrl: "http://127.0.0.1:11434", models: [{ id: "test-local", name: "Test local" }] },
        },
      },
    }),
    baseHash: snapshot.hash,
    acknowledged_skills_loaded: true,
  });
}

/** Seed one inert fake account so OnboardingGate opens while BootstrapGate stays active. */
async function seedFakeAccount(instance: PlayerOneInstance): Promise<void> {
  const authDir = resolvePlayerOneCanonicalAuthDir(instance.env);
  await fs.mkdir(authDir, { recursive: true });
  const authProfilesPath = path.join(authDir, "auth-profiles.json");
  const store = {
    version: 1,
    profiles: {
      "openai:fake-fresh": {
        type: "api_key",
        provider: "openai",
        key: FAKE_KEY,
        metadata: { displayName: "Fake Fresh" },
      },
    },
  };
  const tmpPath = `${authProfilesPath}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmpPath, `${JSON.stringify(store, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await fs.rename(tmpPath, authProfilesPath);

  const onboard = await instance.rpc<{ hasCredentials?: boolean }>("onboard.status", {});
  if (onboard.hasCredentials !== true) {
    throw new Error(`${instance.name} reports hasCredentials !== true; UI would sit on OnboardingGate`);
  }
  const onboarding = await instance.rpc<{ onboarded?: boolean }>("onboarding.status", {});
  if (onboarding.onboarded !== false) {
    throw new Error(`${instance.name} expected fresh install (onboarded: false), got ${JSON.stringify(onboarding)}`);
  }
}

async function main(): Promise<void> {
  const descriptorPath = process.argv[2];
  if (!descriptorPath) {
    throw new Error("usage: onboarding-reload-vault-ui.harness.ts <descriptor.json>");
  }

  // Seed a fresh main workspace containing BOOTSTRAP.md (with no
  // workspace-state.json setupCompletedAt) before boot so player-one-boot.ts
  // caches onboarding as incomplete, matching a brand-new Docker install.
  const mainWorkspace = await fs.mkdtemp(path.join(os.tmpdir(), "onboarding-reload-vault-ws-"));
  await fs.copyFile(BOOTSTRAP_TEMPLATE_PATH, path.join(mainWorkspace, "BOOTSTRAP.md"));

  let instance: PlayerOneInstance | undefined;
  let stopping = false;
  const cleanupWorkspace = async () => {
    await fs.rm(mainWorkspace, { recursive: true, force: true }).catch(() => undefined);
  };
  const stop = async (signal: string) => {
    if (stopping) {
      return;
    }
    stopping = true;
    process.stdout.write(`onboarding-reload-vault-ui-harness stopping on ${signal}\n`);
    if (!instance) {
      await cleanupWorkspace();
      return;
    }
    await instance.stop();
    await cleanupWorkspace();
    process.exit(0);
  };
  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));

  const harness = await reserveHarnessProvider();
  instance = await startPlayerOneInstance({
    name: "onboarding-reload-vault",
    boot: "full",
    startTimeoutMs: START_TIMEOUT_MS,
    env: ({ httpUrl }) => ({
      PLAYER_ONE_NO_RESPAWN: "1",
      PLAYER_ONE_UPDATE_GATE: "off",
      PLAYER_ONE_GATEWAY_PUBLIC_URL: httpUrl,
      ...harness.env,
    }),
    config: {
      agents: {
        list: [{ id: "main", default: true, name: "Ready", workspace: mainWorkspace, tools: resolveTools("main") }],
      },
    },
  });

  if (stopping) {
    await instance.stop();
    await cleanupWorkspace();
    process.exit(0);
  }

  try {
    await waitForProvisionedAgent(instance, { agentId: "main" });
    await waitForResponsiveInstance(instance);
    await giveLocalProvider(instance);
    await routeDefaultToHarness(instance);
    await seedFakeAccount(instance);

    const descriptor: OnboardingReloadVaultDescriptor = {
      name: instance.name,
      httpUrl: instance.httpUrl,
      wsUrl: instance.wsUrl,
      gatewayToken: instance.gatewayToken,
      harnessOrigin: harness.origin,
      onboardingSessionKey: ONBOARDING_SESSION_KEY,
      logPath: instance.logPath,
    };
    await fs.writeFile(descriptorPath, `${JSON.stringify(descriptor, null, 2)}\n`, "utf8");
    process.stdout.write(`onboarding-reload-vault-ui-harness ready ${descriptorPath}\n`);
  } catch (error) {
    await instance.stop();
    await cleanupWorkspace();
    throw error;
  }

  if (stopping) {
    await instance.stop();
    await cleanupWorkspace();
    process.exit(0);
  }
  setInterval(() => {}, 1 << 30);
}

await main();
