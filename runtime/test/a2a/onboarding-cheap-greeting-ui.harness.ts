/**
 * Full-boot fresh-install instance (`onboarded: false`) with ONE inert fake
 * `anthropic` API-key account pointed at the loopback `player-one-test-harness`
 * server, held up for Playwright (`ui/e2e/onboarding-cheap-greeting.spec.ts`).
 *
 * Unlike `onboarding-reload-vault-ui.harness.ts`, this harness does NOT install
 * a custom default routing override: it uses a real curated provider id
 * (`anthropic`) redirected via `models.providers.anthropic.baseUrl` to the
 * loopback harness. That lets the real fresh-install routing ladder run end to
 * end with zero real credentials and zero outbound network calls:
 * - Turn 1 (`onboarding-kickoff`): `need: "cheap"` -> `anthropic/claude-haiku-5-5`
 *   at `low` effort, 0 tools, slim prompt, with browser language/timezone hints.
 * - Turn 2 (operator reply): normal default route -> `anthropic/claude-opus-5-5`
 *   at `high` effort, full tools, full `main` + untouched `BOOTSTRAP.md` prompt.
 * - Real token counts and real Anthropic catalogue dollar costs are recorded in
 *   `sessions.usage` and exposed through a tiny loopback control endpoint.
 */

import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveTools } from "../../src/agents/tools/policy/agent-groups.js";
import { resolvePlayerOneCanonicalAuthDir } from "../../src/canon/paths.js";
import { HARNESS_SCENARIO_HEADER } from "../../src/canon/wire-headers.js";
import { ONBOARDING_SESSION_KEY } from "../../src/platform/onboarding-kickoff.js";
import { reserveHarnessProvider, waitForResponsiveInstance } from "./harness-provider.js";
import { startPlayerOneInstance, waitForProvisionedAgent, type PlayerOneInstance } from "./player-one-instance.js";

const START_TIMEOUT_MS = 10 * 60 * 1000;
const FAKE_ANTHROPIC_KEY = "sk-ant-inert-test-key-onboarding"; // secret-scan-ok: inert fixture
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const BOOTSTRAP_TEMPLATE_PATH = path.join(REPO_ROOT, "ops", "deploy", "templates", "BOOTSTRAP.md");

export type OnboardingCheapGreetingDescriptor = {
  name: string;
  httpUrl: string;
  wsUrl: string;
  gatewayToken: string;
  harnessOrigin: string;
  controlUrl: string;
  onboardingSessionKey: string;
  logPath: string;
};

/**
 * Redirect `anthropic` API requests to the loopback test harness while keeping
 * real curated catalogue models, pricing, and fresh-install routing intact.
 */
async function pointAnthropicAtHarness(instance: PlayerOneInstance, harnessOrigin: string): Promise<void> {
  const snapshot = await instance.rpc<{ hash?: string }>("config.get", {});
  await instance.rpc("config.patch", {
    raw: JSON.stringify({
      models: {
        providers: {
          anthropic: {
            baseUrl: harnessOrigin,
            headers: {
              [HARNESS_SCENARIO_HEADER]: ONBOARDING_SESSION_KEY,
            },
            models: [],
          },
        },
      },
    }),
    baseHash: snapshot.hash,
    acknowledged_skills_loaded: true,
  });
}

/** Seed one inert fake Anthropic API-key profile so OnboardingGate opens while BootstrapGate stays active. */
async function seedFakeAnthropicAccount(instance: PlayerOneInstance): Promise<void> {
  const authDir = resolvePlayerOneCanonicalAuthDir(instance.env);
  await fs.mkdir(authDir, { recursive: true });
  const authProfilesPath = path.join(authDir, "auth-profiles.json");
  const store = {
    version: 1,
    profiles: {
      "anthropic:fake-fresh": {
        type: "api_key",
        provider: "anthropic",
        key: FAKE_ANTHROPIC_KEY,
        metadata: { displayName: "Fake Anthropic Fresh" },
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

/** Start a tiny loopback control server so Playwright can read real `sessions.usage` and `chat.history`. */
async function startControlServer(instance: PlayerOneInstance): Promise<{ server: http.Server; url: string }> {
  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (url.pathname === "/usage") {
          const payload = await instance.rpc("sessions.usage", {
            key: ONBOARDING_SESSION_KEY,
            limit: 10,
          });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(payload));
          return;
        }
        if (url.pathname === "/history") {
          const payload = await instance.rpc("chat.history", {
            sessionKey: ONBOARDING_SESSION_KEY,
            limit: 50,
          });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(payload));
          return;
        }
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
      } catch (error) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("control server did not bind a TCP port");
  }
  return { server, url: `http://127.0.0.1:${address.port}` };
}

async function main(): Promise<void> {
  const descriptorPath = process.argv[2];
  if (!descriptorPath) {
    throw new Error("usage: onboarding-cheap-greeting-ui.harness.ts <descriptor.json>");
  }

  // Seed a fresh main workspace with the real untouched BOOTSTRAP.md and no
  // workspace-state.json setupCompletedAt, matching a brand-new install.
  const mainWorkspace = await fs.mkdtemp(path.join(os.tmpdir(), "onboarding-cheap-greeting-ws-"));
  await fs.copyFile(BOOTSTRAP_TEMPLATE_PATH, path.join(mainWorkspace, "BOOTSTRAP.md"));

  let instance: PlayerOneInstance | undefined;
  let controlServer: http.Server | undefined;
  let stopping = false;
  const cleanup = async () => {
    if (controlServer) {
      await new Promise<void>((resolve) => controlServer!.close(() => resolve()));
      controlServer = undefined;
    }
    await fs.rm(mainWorkspace, { recursive: true, force: true }).catch(() => undefined);
  };
  const stop = async (signal: string) => {
    if (stopping) {
      return;
    }
    stopping = true;
    process.stdout.write(`onboarding-cheap-greeting-ui-harness stopping on ${signal}\n`);
    if (instance) {
      await instance.stop();
    }
    await cleanup();
    process.exit(0);
  };
  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));

  const harness = await reserveHarnessProvider();
  instance = await startPlayerOneInstance({
    name: "onboarding-cheap-greeting",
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
    await cleanup();
    process.exit(0);
  }

  try {
    await waitForProvisionedAgent(instance, { agentId: "main" });
    await waitForResponsiveInstance(instance);
    await pointAnthropicAtHarness(instance, harness.origin);
    await seedFakeAnthropicAccount(instance);
    const control = await startControlServer(instance);
    controlServer = control.server;

    const descriptor: OnboardingCheapGreetingDescriptor = {
      name: instance.name,
      httpUrl: instance.httpUrl,
      wsUrl: instance.wsUrl,
      gatewayToken: instance.gatewayToken,
      harnessOrigin: harness.origin,
      controlUrl: control.url,
      onboardingSessionKey: ONBOARDING_SESSION_KEY,
      logPath: instance.logPath,
    };
    await fs.writeFile(descriptorPath, `${JSON.stringify(descriptor, null, 2)}\n`, "utf8");
    process.stdout.write(`onboarding-cheap-greeting-ui-harness ready ${descriptorPath}\n`);
  } catch (error) {
    await instance.stop();
    await cleanup();
    throw error;
  }

  if (stopping) {
    await instance.stop();
    await cleanup();
    process.exit(0);
  }
  setInterval(() => {}, 1 << 30);
}

await main();
