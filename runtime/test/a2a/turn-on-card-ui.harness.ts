/**
 * One full-boot instance with a loopback scripted model and two fake accounts
 * seeded off in Arc, held up for Playwright to drive (`ui/e2e/turn-on-card-non-blocking.spec.ts`).
 *
 * Follows `pairing-ui-journey.harness.ts`: Playwright owns the browser and this
 * child process owns the isolated runtime, writing a descriptor JSON and printing
 * one ready line on stdout. Stop with SIGINT/SIGTERM.
 *
 *   npx tsx runtime/test/a2a/turn-on-card-ui.harness.ts /tmp/turn-on-card.json
 *
 * Why full boot: `player-one-test-harness` registers during boot, `sessions.db`
 * is durable on disk, and the real `providers` tool + exec-approval card +
 * `onboard.status` RPCs all run on the real gateway.
 *
 * No real credentials and no outbound provider calls:
 * - Model turns go only to the loopback `player-one-test-harness` server.
 * - The two seeded fake accounts (`openai:fake-alpha`, `openai:fake-beta`) hold
 *   inert fixture keys, start with `arcUse.allowed = false`, and `openai` API-key
 *   profiles have no background usage poller (`provider-usage.shared.ts`).
 */

import fs from "node:fs/promises";
import path from "node:path";
import { resolveTools } from "../../src/agents/tools/policy/agent-groups.js";
import { resolvePlayerOneCanonicalAuthDir } from "../../src/canon/paths.js";
import {
  HARNESS_RESPONSES_MODEL,
  reserveHarnessProvider,
  routeDefaultToHarness,
  waitForResponsiveInstance,
} from "./harness-provider.js";
import {
  markModelNewsSeen,
  startPlayerOneInstance,
  waitForProvisionedAgent,
  type PlayerOneInstance,
} from "./player-one-instance.js";

const START_TIMEOUT_MS = 10 * 60 * 1000;
const SEEDED_AT = "2026-12-08T00:00:00.000Z";
const FAKE_ALPHA_KEY = "inert-test-key-alpha"; // secret-scan-ok: inert fixture
const FAKE_BETA_KEY = "inert-test-key-beta"; // secret-scan-ok: inert fixture

export type SeededAccountDescriptor = {
  profileId: string;
  displayName: string;
  cardName: string;
};

export type TurnOnCardHarnessDescriptor = {
  name: string;
  httpUrl: string;
  wsUrl: string;
  /** Shared gateway token for minting a single-use browser bootstrap token. */
  gatewayToken: string;
  harnessOrigin: string;
  sessionKey: string;
  authProfilesPath: string;
  logPath: string;
  accounts: {
    yes: SeededAccountDescriptor;
    no: SeededAccountDescriptor;
  };
};

const SEEDED_ACCOUNTS: TurnOnCardHarnessDescriptor["accounts"] = {
  yes: {
    profileId: "openai:fake-alpha",
    displayName: "Fake Alpha",
    cardName: "Fake Alpha (OpenAI)",
  },
  no: {
    profileId: "openai:fake-beta",
    displayName: "Fake Beta",
    cardName: "Fake Beta (OpenAI)",
  },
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

/**
 * Seed two fake accounts into this instance's isolated canonical `auth-profiles.json`,
 * both explicitly off in Arc (`arcUse.allowed: false`). Written atomically so the
 * gateway's mtime-keyed cache reloads on the next read.
 */
async function seedFakeAccounts(instance: PlayerOneInstance): Promise<string> {
  const authDir = resolvePlayerOneCanonicalAuthDir(instance.env);
  await fs.mkdir(authDir, { recursive: true });
  const authProfilesPath = path.join(authDir, "auth-profiles.json");

  let existing: Record<string, unknown> = {};
  try {
    const raw = await fs.readFile(authProfilesPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      existing = parsed as Record<string, unknown>;
    }
  } catch {
    // Fresh instance: start from a clean v1 store.
  }

  const profiles = {
    ...(existing.profiles && typeof existing.profiles === "object"
      ? (existing.profiles as Record<string, unknown>)
      : {}),
    [SEEDED_ACCOUNTS.yes.profileId]: {
      type: "api_key",
      provider: "openai",
      key: FAKE_ALPHA_KEY,
      metadata: { displayName: SEEDED_ACCOUNTS.yes.displayName },
    },
    [SEEDED_ACCOUNTS.no.profileId]: {
      type: "api_key",
      provider: "openai",
      key: FAKE_BETA_KEY,
      metadata: { displayName: SEEDED_ACCOUNTS.no.displayName },
    },
  };

  const arcUse = {
    ...(existing.arcUse && typeof existing.arcUse === "object" ? (existing.arcUse as Record<string, unknown>) : {}),
    [SEEDED_ACCOUNTS.yes.profileId]: { allowed: false, by: "operator", at: SEEDED_AT },
    [SEEDED_ACCOUNTS.no.profileId]: { allowed: false, by: "operator", at: SEEDED_AT },
  };

  const nextStore = {
    ...existing,
    version: typeof existing.version === "number" ? existing.version : 1,
    accountUseSince: typeof existing.accountUseSince === "string" ? existing.accountUseSince : SEEDED_AT,
    profiles,
    arcUse,
  };

  const tmpPath = `${authProfilesPath}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmpPath, `${JSON.stringify(nextStore, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await fs.rename(tmpPath, authProfilesPath);

  const status = await instance.rpc<{
    hasCredentials?: boolean;
    providers?: Array<{ id?: string; uses?: { arc?: { allowed?: boolean } } }>;
  }>("onboard.status", {});

  if (status.hasCredentials !== true) {
    throw new Error(`${instance.name} reports hasCredentials !== true; UI would sit on OnboardingGate`);
  }
  for (const account of Object.values(SEEDED_ACCOUNTS)) {
    const row = status.providers?.find((entry) => entry.id === account.profileId);
    if (!row) {
      throw new Error(`seeded account ${account.profileId} missing from onboard.status`);
    }
    if (row.uses?.arc?.allowed !== false) {
      throw new Error(
        `seeded account ${account.profileId} expected uses.arc.allowed=false, got ${String(row.uses?.arc?.allowed)}`,
      );
    }
  }

  return authProfilesPath;
}

async function main(): Promise<void> {
  const descriptorPath = process.argv[2];
  if (!descriptorPath) {
    throw new Error("usage: turn-on-card-ui.harness.ts <descriptor.json>");
  }

  let instance: PlayerOneInstance | undefined;
  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) {
      return;
    }
    stopping = true;
    process.stdout.write(`turn-on-card-ui-harness stopping on ${signal}\n`);
    if (!instance) {
      process.stdout.write("turn-on-card-ui-harness: boot still running; stopping as soon as it settles\n");
      return;
    }
    await instance.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));

  const harness = await reserveHarnessProvider();
  instance = await startPlayerOneInstance({
    name: "turn-on-card",
    boot: "full",
    startTimeoutMs: START_TIMEOUT_MS,
    env: ({ httpUrl }) => ({
      PLAYER_ONE_NO_RESPAWN: "1",
      PLAYER_ONE_GATEWAY_PUBLIC_URL: httpUrl,
      ...harness.env,
    }),
    // Register `main` explicitly with the real `main` tool group (which owns
    // `providers` via `TOOLS_PROVISIONING`) so `sessions.create({ agentId: "main" })`
    // succeeds without relying on default-id fallback.
    config: {
      agents: {
        list: [{ id: "main", default: true, name: "Main", tools: resolveTools("main") }],
      },
    },
  });

  if (stopping) {
    await instance.stop();
    process.exit(0);
  }

  try {
    await waitForProvisionedAgent(instance, { agentId: "main" });
    await markModelNewsSeen(instance);
    await waitForResponsiveInstance(instance);
    await giveLocalProvider(instance);
    await routeDefaultToHarness(instance);
    const authProfilesPath = await seedFakeAccounts(instance);

    // `providers` belongs to TOOLS_PROVISIONING (main-only). Create a dedicated
    // session for `main` and pin it to the loopback scripted harness model.
    const created = await instance.rpc<{ key: string }>("sessions.create", { agentId: "main" });
    const sessionKey = created.key;
    const patched = await instance.rpc<{ resolved?: { modelProvider?: string; model?: string } }>("sessions.patch", {
      key: sessionKey,
      model: HARNESS_RESPONSES_MODEL,
    });
    const [expectedProvider, expectedModel] = HARNESS_RESPONSES_MODEL.split("/");
    if (patched.resolved?.modelProvider !== expectedProvider || patched.resolved?.model !== expectedModel) {
      throw new Error(
        `sessions.patch did not resolve ${HARNESS_RESPONSES_MODEL}: got ${JSON.stringify(patched.resolved)}`,
      );
    }

    const descriptor: TurnOnCardHarnessDescriptor = {
      name: instance.name,
      httpUrl: instance.httpUrl,
      wsUrl: instance.wsUrl,
      gatewayToken: instance.gatewayToken,
      harnessOrigin: harness.origin,
      sessionKey,
      authProfilesPath,
      logPath: instance.logPath,
      accounts: SEEDED_ACCOUNTS,
    };
    await fs.writeFile(descriptorPath, `${JSON.stringify(descriptor, null, 2)}\n`, "utf8");
    process.stdout.write(`turn-on-card-ui-harness ready ${descriptorPath}\n`);
  } catch (error) {
    await instance.stop();
    throw error;
  }

  if (stopping) {
    await instance.stop();
    process.exit(0);
  }
  setInterval(() => {}, 1 << 30);
}

await main();
