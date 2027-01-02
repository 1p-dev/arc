/**
 * Two full-boot instances, held up for a browser to drive.
 *
 * Author: lane `{01u}` (section 01, the minimal pairing UI). The instances are
 * lane `{07}`'s fixture and the journey they are booted for is the one
 * `pairing-journey.e2e.test.ts` walks through the RPCs -- this exists so the
 * same journey can be walked through the PAGE, by a real browser, which is the
 * only thing that proves the UI and not just the contract it was written from.
 *
 * It is a process rather than a vitest fixture because Playwright owns the
 * browser and vitest owns the instances, and neither runner hosts the other.
 * So: boot the pair, write a descriptor a browser runner can read, and wait to
 * be told to stop. `ui/e2e/a2a-pairing.spec.ts` spawns it and kills it; run it
 * by hand and Ctrl-C does the same.
 *
 *   npx tsx runtime/test/a2a/pairing-ui-journey.harness.ts /tmp/a2a-instances.json
 *
 * WHY FULL BOOT. A minimal instance answers `:memory:` for `1p.db`, so every
 * pairing row would die inside the process that made it, and the A2A HTTP route
 * is installed by core registrations a minimal boot skips. About 80 seconds and
 * roughly 800 MB per instance: hold the test-runner lock while this runs.
 */

import { writeFile } from "node:fs/promises";
import {
  markModelNewsSeen,
  startPlayerOneInstancePair,
  waitForProvisionedAgent,
  type PlayerOneInstancePair,
} from "./player-one-instance.js";

/** Two full boots and their provisioning. Generous, and still bounded. */
const START_TIMEOUT_MS = 10 * 60 * 1000;

/** The agent both instances are asked about. `main` is a fallback, not an agent. */
const PROVISIONED_AGENT_ID = "general";

export type InstanceDescriptor = {
  name: string;
  httpUrl: string;
  wsUrl: string;
  /** The shared token this instance accepts. Mints bootstrap tokens; never goes in a browser. */
  gatewayToken: string;
  agentId: string;
  logPath: string;
};

export type HarnessDescriptor = { alpha: InstanceDescriptor; beta: InstanceDescriptor };

function describe(instance: PlayerOneInstancePair["alpha"]): InstanceDescriptor {
  return {
    name: instance.name,
    httpUrl: instance.httpUrl,
    wsUrl: instance.wsUrl,
    gatewayToken: instance.gatewayToken,
    agentId: PROVISIONED_AGENT_ID,
    logPath: instance.logPath,
  };
}

/**
 * Give an instance a provider, or the browser never reaches any page.
 *
 * `onboard.status` answers `hasCredentials: false` on a fresh home, and
 * `OnboardingGate` then replaces EVERY route with the connect-a-provider
 * screen -- so a browser sent to `/admin/agent-sharing` lands on provider setup
 * instead. The first live run of this check found exactly that, and the second
 * found the subtler half: the gate re-probes on every navigation, so an
 * instance that passes once can fail on the next click.
 *
 * A local `ollama` endpoint is the least credential-like thing that satisfies
 * it: `agents/auth-profiles/onboard-status.ts` counts a keyless LOCAL provider
 * because it is genuinely runnable without auth, so no fake secret goes on
 * disk. Nothing in this journey runs a turn, and nothing dials the endpoint.
 *
 * Through `config.patch` and NOT by writing the file. An external write races
 * the runtime's own: patching `1p.json` from outside worked on one instance
 * and was silently clobbered on the other when the runtime next wrote its
 * config from an in-memory copy that predated the patch. Config is the
 * runtime's lifeline -- ask the process that owns it.
 */
async function giveLocalProvider(instance: PlayerOneInstancePair["alpha"]): Promise<void> {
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
    // The config-safety gate. Read: this writes one provider stanza into a
    // throwaway instance's config and touches nothing else.
    acknowledged_skills_loaded: true,
  });
  const after = await instance.rpc<{ hasCredentials?: boolean }>("onboard.status", {});
  if (after.hasCredentials !== true) {
    throw new Error(`${instance.name} still reports no credentials, so the UI will sit on the onboarding gate`);
  }
}

async function main(): Promise<void> {
  const descriptorPath = process.argv[2];
  if (!descriptorPath) {
    throw new Error("usage: pairing-ui-journey.harness.ts <descriptor.json>");
  }

  // Armed BEFORE the boot, because a signal that arrives during it is the case
  // that orphans two 800 MB gateways: they exist, this process does not know
  // about them yet, and exiting abandons them holding their ports. It happened
  // once, to a Playwright hook timing out at its own 30 s default while the
  // boot was four minutes in. So a signal during the boot is remembered, the
  // boot is allowed to finish, and the pair is stopped then -- slower than
  // dying on the spot, and it leaves nothing behind.
  let pair: PlayerOneInstancePair | undefined;
  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) {
      return;
    }
    stopping = true;
    process.stdout.write(`a2a-ui-harness stopping on ${signal}\n`);
    if (!pair) {
      process.stdout.write("a2a-ui-harness: boot still running; stopping as soon as it settles\n");
      return;
    }
    // The pair's own stop, not one and then the other: it stops both even when
    // the first throws, and a full-boot gateway left behind holds a port and
    // most of a gigabyte.
    await pair.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));

  // ALPHA is the one that gets asked for, so it has to know the address BETA
  // will reach it at: the request signature covers `@authority` and the
  // receiving side refuses an authority it does not answer for. The callback
  // form gets the port before the child is spawned, so this costs no restart.
  pair = await startPlayerOneInstancePair({
    boot: "full",
    startTimeoutMs: START_TIMEOUT_MS,
    env: ({ httpUrl }) => ({
      // Without this the runtime restarts by respawning itself with a fresh
      // pid, and the fixture is then holding a pid that has already gone while
      // its successor keeps the port.
      PLAYER_ONE_NO_RESPAWN: "1",
      PLAYER_ONE_GATEWAY_PUBLIC_URL: httpUrl,
    }),
  });

  if (stopping) {
    await pair.stop();
    process.exit(0);
  }

  try {
    await Promise.all([
      waitForProvisionedAgent(pair.alpha, { agentId: PROVISIONED_AGENT_ID }),
      waitForProvisionedAgent(pair.beta, { agentId: PROVISIONED_AGENT_ID }),
    ]);
  } catch (error) {
    await pair.stop();
    throw error;
  }

  await Promise.all([giveLocalProvider(pair.alpha), giveLocalProvider(pair.beta)]);
  await Promise.all([markModelNewsSeen(pair.alpha), markModelNewsSeen(pair.beta)]);

  const descriptor: HarnessDescriptor = { alpha: describe(pair.alpha), beta: describe(pair.beta) };
  await writeFile(descriptorPath, `${JSON.stringify(descriptor, null, 2)}\n`, "utf8");
  // The only line the parent parses. Everything else on stdout is the children.
  process.stdout.write(`a2a-ui-harness ready ${descriptorPath}\n`);

  if (stopping) {
    await pair.stop();
    process.exit(0);
  }
  // Nothing else keeps the loop alive once the boots have settled.
  setInterval(() => {}, 1 << 30);
}

await main();
