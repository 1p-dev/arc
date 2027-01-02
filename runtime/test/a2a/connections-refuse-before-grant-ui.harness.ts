/**
 * One full-boot instance with the `player-one-test-service` adapter enabled
 * against the repo's loopback `oauth-connection-receiver` fixture and a
 * loopback scripted model (`player-one-test-harness`), held up for Playwright
 * to drive (`ui/e2e/connections-refuse-before-grant.spec.ts`).
 *
 * Proves PR #1224 (T-1210: refuse before writing owner Vault grant) end to end
 * with zero real accounts, zero outbound calls, and zero runtime code changes:
 * - Spawns `platform-tests/fixtures/oauth-connection-receiver/server.mjs` on an
 *   ephemeral `127.0.0.1` port with `DELETE /control/state` before and after.
 * - Enables `player-one-test-service` only inside this isolated runtime via the
 *   existing `PLAYER_ONE_TEST_CONNECTION_RECEIVER_URL` env variable.
 * - Connects read-only (`scheduler.read`) through the real flow: Vault client
 *   capture -> `connections.start` -> fake `/oauth/authorize` -> real gateway
 *   `GET /oauth/player-one-test-service/callback` -> real token exchange.
 * - Revokes all non-integration grants (the capture project grant and the
 *   temporary setup-time grant on `main`) and asserts that ONLY the runtime's
 *   `integration:player-one-test-service` (`use`) grant remains before handoff.
 *
 * Follows `turn-on-card-ui.harness.ts`: stop with SIGINT/SIGTERM.
 *
 *   npx tsx runtime/test/a2a/connections-refuse-before-grant-ui.harness.ts /tmp/t1210.json
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveTools } from "../../src/agents/tools/policy/agent-groups.js";
import { DEFAULT_PROJECT_ID } from "../../src/projects/types.js";
import {
  HARNESS_RESPONSES_MODEL,
  reserveHarnessProvider,
  routeDefaultToHarness,
  waitForResponsiveInstance,
} from "./harness-provider.js";
import { getFreePort } from "./instance-process.js";
import {
  markModelNewsSeen,
  startPlayerOneInstance,
  waitForProvisionedAgent,
  type PlayerOneInstance,
} from "./player-one-instance.js";

const START_TIMEOUT_MS = 10 * 60 * 1000;
const RECEIVER_READY_TIMEOUT_MS = 30_000;
const CLIENT_ID = "player-one-e2e-client";
const CLIENT_SECRET = "inert-t1210-oauth-client-secret"; // secret-scan-ok: inert fixture
const ADAPTER_ID = "player-one-test-service";
const CALLBACK_PATH = `/oauth/${ADAPTER_ID}/callback`;

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, "..", "..", "..");
const RECEIVER_SCRIPT = path.join(REPO_ROOT, "platform-tests", "fixtures", "oauth-connection-receiver", "server.mjs");

export type VaultGrantRecord = {
  id: string;
  itemId: string;
  principalType: string;
  principalId?: string;
  projectId?: string;
  effect: "allow" | "deny";
  actions: string[];
};

export type ConnectionsRefuseBeforeGrantDescriptor = {
  name: string;
  httpUrl: string;
  wsUrl: string;
  gatewayToken: string;
  harnessOrigin: string;
  receiverOrigin: string;
  projectId: string;
  sessionKey: string;
  itemId: string;
  connectionRef: {
    source: "connection";
    provider: "player-one";
    adapter: string;
    id: string;
  };
  logPath: string;
};

type ReceiverProcess = {
  origin: string;
  child: ChildProcessWithoutNullStreams;
  stop: () => Promise<void>;
};

async function vaultAdmin<T>(instance: PlayerOneInstance, body: Record<string, unknown>): Promise<T> {
  const response = await fetch(`${instance.httpUrl}/__jobs__/vault/admin`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${instance.gatewayToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const payload = (await response.json().catch(() => null)) as T | null;
  if (!response.ok || !payload) {
    throw new Error(`vault admin ${String(body.action)} failed (${response.status}): ${JSON.stringify(payload)}`);
  }
  return payload;
}

async function captureClientBundle(instance: PlayerOneInstance, projectId: string): Promise<string> {
  const begin = await fetch(`${instance.httpUrl}/__jobs__/vault/capture/begin`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${instance.gatewayToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      operation: "create",
      projectId,
      metadata: {
        kind: "credential-bundle",
        exposure: "secure-only",
        title: "Player One OAuth test client",
        description: "Disposable client for the isolated T-1210 connection test.",
        tags: [ADAPTER_ID, "oauth-client", "test-only"],
        aliases: ["player one oauth test client"],
      },
    }),
  });
  const opened = (await begin.json().catch(() => null)) as { uploadPath?: string; message?: string } | null;
  if (!begin.ok || typeof opened?.uploadPath !== "string") {
    throw new Error(`vault capture/begin failed (${begin.status}): ${JSON.stringify(opened)}`);
  }

  const upload = await fetch(`${instance.httpUrl}${opened.uploadPath}`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${instance.gatewayToken}`,
      "Content-Type": "application/octet-stream",
    },
    body: JSON.stringify({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET, // secret-scan-ok: inert fixture
    }),
  });
  const uploaded = (await upload.json().catch(() => null)) as {
    item?: { ref?: { id?: string } };
    message?: string;
  } | null;
  const itemId = uploaded?.item?.ref?.id;
  if (!upload.ok || typeof itemId !== "string" || !itemId) {
    throw new Error(`vault capture upload failed (${upload.status}): ${JSON.stringify(uploaded)}`);
  }
  return itemId;
}

async function startOAuthReceiver(params: { port: number; redirectUri: string }): Promise<ReceiverProcess> {
  const origin = `http://127.0.0.1:${params.port}`;
  const child = spawn(process.execPath, [RECEIVER_SCRIPT], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(params.port),
      OAUTH_CLIENT_ID: CLIENT_ID,
      OAUTH_CLIENT_SECRET: CLIENT_SECRET, // secret-scan-ok: inert fixture
      OAUTH_REDIRECT_URI: params.redirectUri,
    },
    detached: true,
  });

  let output = "";
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });

  const stop = async (): Promise<void> => {
    await fetch(`${origin}/control/state`, { method: "DELETE" }).catch(() => undefined);
    if (child.exitCode === null) {
      try {
        if (child.pid) {
          process.kill(-child.pid, "SIGTERM");
        } else {
          child.kill("SIGTERM");
        }
      } catch {
        child.kill("SIGTERM");
      }
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          try {
            if (child.pid) {
              process.kill(-child.pid, "SIGKILL");
            }
          } catch {
            // Already exited.
          }
          resolve();
        }, 5_000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  };

  const deadline = Date.now() + RECEIVER_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`oauth-connection-receiver exited early (${child.exitCode}):\n${output.slice(-2000)}`);
    }
    try {
      const res = await fetch(`${origin}/health`);
      if (res.ok) {
        const reset = await fetch(`${origin}/control/state`, { method: "DELETE" });
        if (!reset.ok) {
          throw new Error(`receiver DELETE /control/state failed (${reset.status})`);
        }
        return { origin, child, stop };
      }
    } catch {
      // Wait for loopback listener to bind.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await stop();
  throw new Error(`oauth-connection-receiver did not become healthy in ${RECEIVER_READY_TIMEOUT_MS}ms:\n${output}`);
}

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

async function connectReadOnlyAndStripOwnerGrants(
  instance: PlayerOneInstance,
  receiverOrigin: string,
  projectId: string,
): Promise<{
  itemId: string;
  connectionRef: ConnectionsRefuseBeforeGrantDescriptor["connectionRef"];
}> {
  const itemId = await captureClientBundle(instance, projectId);
  const vaultRef = { source: "vault", provider: "player-one", id: itemId };

  // `connections.start` acts as the owner agent (`main`, unscoped page caller)
  // and checks `requireVaultUse`. Grant `main` temporarily only for start;
  // every non-integration grant is revoked straight after the OAuth callback.
  await vaultAdmin(instance, {
    action: "grant",
    ref: vaultRef,
    principalType: "agent",
    principalId: "main",
    grantProjectId: "all",
    actions: ["discover", "use"],
  });

  const started = await instance.rpc<{
    connectionId: string;
    authorizationUrl: string;
    callbackUrl: string;
    scopes: string[];
    access: string;
  }>("connections.start", {
    adapter: ADAPTER_ID,
    credentialItemId: itemId,
    options: { access: "readonly" },
  });

  const expectedCallbackUrl = `https://127.0.0.1:${instance.port}${CALLBACK_PATH}`;
  if (started.callbackUrl !== expectedCallbackUrl) {
    throw new Error(`unexpected callbackUrl: got ${started.callbackUrl}, expected ${expectedCallbackUrl}`);
  }
  if (!started.authorizationUrl.startsWith(`${receiverOrigin}/oauth/authorize`)) {
    throw new Error(`unexpected authorizationUrl: ${started.authorizationUrl}`);
  }

  // Hit the fake receiver's real /oauth/authorize endpoint and capture its 302 redirect.
  const authResponse = await fetch(started.authorizationUrl, { redirect: "manual" });
  if (authResponse.status !== 302) {
    const body = await authResponse.text().catch(() => "");
    throw new Error(`fake receiver /oauth/authorize returned ${authResponse.status}: ${body}`);
  }
  const location = authResponse.headers.get("location");
  if (!location) {
    throw new Error("fake receiver /oauth/authorize returned 302 with no Location header");
  }
  const callbackRedirect = new URL(location);
  if (callbackRedirect.origin !== `https://127.0.0.1:${instance.port}` || callbackRedirect.pathname !== CALLBACK_PATH) {
    throw new Error(`unexpected redirect Location from fake receiver: ${location}`);
  }

  // Deliver the exact path + query (`code` and `state`) to the real loopback gateway callback.
  const callbackResponse = await fetch(`${instance.httpUrl}${callbackRedirect.pathname}${callbackRedirect.search}`);
  const callbackHtml = await callbackResponse.text();
  if (callbackResponse.status !== 200 || !callbackHtml.includes("Test service connected")) {
    throw new Error(`real OAuth callback failed (${callbackResponse.status}): ${callbackHtml.slice(0, 500)}`);
  }

  const status = await instance.rpc<{
    status: string;
    connectionRef?: ConnectionsRefuseBeforeGrantDescriptor["connectionRef"];
  }>("connections.status", {
    adapter: ADAPTER_ID,
    connectionId: started.connectionId,
  });
  if (status.status !== "complete" || !status.connectionRef || status.connectionRef.id !== itemId) {
    throw new Error(`connections.status did not report complete: ${JSON.stringify(status)}`);
  }

  // Strip every non-integration grant (the capture project grant and the
  // temporary setup-time `agent:main` grant) so the owner agent starts Step A
  // with zero grants on the connected item.
  const initialGrants = (
    await vaultAdmin<{ ok: true; grants: VaultGrantRecord[] }>(instance, {
      action: "grants",
      ref: vaultRef,
    })
  ).grants;

  for (const grant of initialGrants) {
    if (grant.principalType !== "integration") {
      await vaultAdmin(instance, { action: "revoke", grantId: grant.id });
    }
  }

  const remaining = (
    await vaultAdmin<{ ok: true; grants: VaultGrantRecord[] }>(instance, {
      action: "grants",
      ref: vaultRef,
    })
  ).grants;

  const nonIntegration = remaining.filter((grant) => grant.principalType !== "integration");
  if (nonIntegration.length > 0) {
    throw new Error(`expected zero non-integration grants after setup revoke, found: ${JSON.stringify(remaining)}`);
  }
  const hasRuntimeGrant = remaining.some(
    (grant) =>
      grant.principalType === "integration" &&
      grant.principalId === ADAPTER_ID &&
      grant.effect === "allow" &&
      grant.actions.includes("use"),
  );
  if (!hasRuntimeGrant) {
    throw new Error(`expected runtime integration grant for ${ADAPTER_ID}, found: ${JSON.stringify(remaining)}`);
  }

  return { itemId, connectionRef: status.connectionRef };
}

async function main(): Promise<void> {
  const descriptorPath = process.argv[2];
  if (!descriptorPath) {
    throw new Error("usage: connections-refuse-before-grant-ui.harness.ts <descriptor.json>");
  }

  let instance: PlayerOneInstance | undefined;
  let receiver: ReceiverProcess | undefined;
  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) {
      return;
    }
    stopping = true;
    process.stdout.write(`connections-refuse-before-grant-ui-harness stopping on ${signal}\n`);
    if (receiver) {
      await receiver.stop().catch(() => undefined);
    }
    if (!instance) {
      process.stdout.write("connections-refuse-before-grant-ui-harness: boot still running; stopping when settled\n");
      return;
    }
    await instance.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));

  const harness = await reserveHarnessProvider();
  const receiverPort = await getFreePort();
  const receiverOrigin = `http://127.0.0.1:${receiverPort}`;

  instance = await startPlayerOneInstance({
    name: "connections-t1210",
    boot: "full",
    startTimeoutMs: START_TIMEOUT_MS,
    env: ({ port }) => ({
      PLAYER_ONE_NO_RESPAWN: "1",
      PLAYER_ONE_TEST_CONNECTION_RECEIVER_URL: receiverOrigin,
      PLAYER_ONE_GATEWAY_PUBLIC_URL: `https://127.0.0.1:${port}`,
      ...harness.env,
    }),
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
    receiver = await startOAuthReceiver({
      port: receiverPort,
      redirectUri: `https://127.0.0.1:${instance.port}${CALLBACK_PATH}`,
    });

    await waitForProvisionedAgent(instance, { agentId: "main" });
    await markModelNewsSeen(instance);
    await waitForResponsiveInstance(instance);
    await giveLocalProvider(instance);
    await routeDefaultToHarness(instance);

    const projectId = DEFAULT_PROJECT_ID;
    const { itemId, connectionRef } = await connectReadOnlyAndStripOwnerGrants(instance, receiverOrigin, projectId);

    const created = await instance.rpc<{ key: string }>("sessions.create", {
      agentId: "main",
      projectId,
    });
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

    const descriptor: ConnectionsRefuseBeforeGrantDescriptor = {
      name: instance.name,
      httpUrl: instance.httpUrl,
      wsUrl: instance.wsUrl,
      gatewayToken: instance.gatewayToken,
      harnessOrigin: harness.origin,
      receiverOrigin: receiver.origin,
      projectId,
      sessionKey,
      itemId,
      connectionRef,
      logPath: instance.logPath,
    };
    await fs.writeFile(descriptorPath, `${JSON.stringify(descriptor, null, 2)}\n`, "utf8");
    process.stdout.write(`connections-refuse-before-grant-ui-harness ready ${descriptorPath}\n`);
  } catch (error) {
    await receiver?.stop().catch(() => undefined);
    await instance.stop();
    throw error;
  }

  await new Promise(() => {});
}

void main().catch((error) => {
  process.stderr.write(
    `connections-refuse-before-grant-ui-harness failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exit(1);
});
