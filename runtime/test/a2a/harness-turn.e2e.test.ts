/**
 * A local agent takes a real turn with no provider, no credential and no network.
 *
 * Everything milestone 1 asks of the HOST side needs this: a peer sends a
 * message, the agent that runs here answers, the answer goes back. Until an
 * agent on a fixture instance can genuinely answer, the paired scenario has
 * nothing to assert about.
 *
 * ## Why this file exists on its own, before anything is built on it
 *
 * An unproven harness is the instrument that reports success while telling you
 * nothing. If the provider is not registered, or the model override did not
 * reach the agent, or the scenario went to a port belonging to somebody else,
 * the turn still ends and `agent.wait` still settles; only the WORDS differ, and
 * only if someone asserts on them. So the scenario texts here are strings no
 * model could produce, and the test asserts on the captures as well as the
 * transcript: the transcript says what the chat holds, the capture says a
 * provider was asked and which model served it. A turn that died before it
 * reached a provider settles much like one that ran, and the capture is the only
 * thing that separates them.
 *
 * ## The port is the fact this proves for a pair
 *
 * `PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT` is asserted to be this instance's own and
 * NOT the default: two instances on one port share one scenario space, and the
 * failure that produces is silent step-stealing between them. Proving it on one
 * instance is cheap; discovering it on a pair costs the run.
 *
 * ## Cost
 *
 * One FULL boot, plus the wait for the boot's own CPU-bound steps to finish,
 * plus two turns. `test/a2a/README.md` measures the boot at 79 s cold on this
 * box; the steps after it cost minutes more, and `waitForResponsiveInstance`
 * says why. The full boot is not a choice: the provider registers into the
 * catalogue during boot, and a minimal instance has no real session store.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_HARNESS_DEFAULT_PORT } from "../../src/agents/test-harness/catalog.js";
import { scaleTestTimeout } from "../helpers/timeout-scale.js";
import {
  HARNESS_RESPONSES_MODEL,
  type HarnessProvider,
  harnessIsServing,
  putHarnessScenario,
  readHarnessRequests,
  reserveHarnessProvider,
  waitForAssistantText,
  waitForResponsiveInstance,
} from "./harness-provider.js";
import { PROVISIONED_AGENT_ID } from "./pairing-steps.js";
import { type PlayerOneInstance, startPlayerOneInstance, waitForProvisionedAgent } from "./player-one-instance.js";

const BOOT_TIMEOUT_MS = scaleTestTimeout(420_000);
const TEST_TIMEOUT_MS = scaleTestTimeout(900_000);
/** Each turn, bounded well past the longest boot block measured here. */
const TURN_DEADLINE_MS = scaleTestTimeout(420_000);

type PatchResult = { resolved?: { modelProvider?: string; model?: string } };

describe("a host agent answering from the model harness", () => {
  let instance: PlayerOneInstance;
  let harness: HarnessProvider;
  let sessionKey: string;
  let patched: PatchResult;

  beforeAll(async () => {
    harness = await reserveHarnessProvider();
    instance = await startPlayerOneInstance({
      name: "harness",
      // The provider registers during boot, and an agent has to be provisioned
      // before a model can be set on it. Minimal cannot show either.
      boot: "full",
      startTimeoutMs: BOOT_TIMEOUT_MS,
      // The callback form, so a PAIR gives each instance its own port from the
      // same call site rather than sharing the default.
      env: ({ httpUrl }) => ({ PLAYER_ONE_GATEWAY_PUBLIC_URL: httpUrl, ...harness.env }),
    });
    await waitForProvisionedAgent(instance);
    // Provisioned is not idle. See `waitForResponsiveInstance`: the boot's own
    // skills-sync blocked this instance's event loop for 223 s AFTER agents were
    // provisioned, and a turn sent into that window queues behind it while the
    // websocket dies of its own ping timeout.
    await waitForResponsiveInstance(instance);

    // A PROVISIONED agent, never a created one. `agents.create` writes the
    // config, the watcher answers a config change with a reload, and the first
    // run of this file lost a four-minute turn to exactly that: the socket
    // closed mid-turn with 1006 and the harness was never asked, which reads as
    // a hung model rather than as a restart. A session patch writes the session
    // store and nothing else, so nothing here disturbs the running process.
    const created = await instance.rpc<{ key: string }>("sessions.create", {
      agentId: PROVISIONED_AGENT_ID,
    });
    sessionKey = created.key;

    // On the SESSION rather than on the agent, and deliberately: `agents.update`
    // writes the config and waits on the hot reload to reach the running
    // process, so the first turn would race it. A session patch takes effect at
    // once and hands back what it resolved, which is a confirmation the config
    // path cannot give -- `config.get` reads the FILE, so it can only say the
    // write landed on disk.
    patched = await instance.rpc<PatchResult>("sessions.patch", {
      key: sessionKey,
      model: HARNESS_RESPONSES_MODEL,
    });
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    await instance?.stop();
  }, 120_000);

  /**
   * What the provider was asked, as a sentence.
   *
   * Attached to a turn failure, because "the turn did not finish" and "the turn
   * never reached a provider" look identical from the outside and want
   * completely different things from whoever reads the failure.
   */
  async function describeHarnessTraffic(): Promise<string> {
    try {
      const captures = await readHarnessRequests({ origin: harness.origin, key: sessionKey });
      if (captures.length === 0) {
        return `harness on ${harness.origin} was never asked for ${sessionKey}`;
      }
      return `harness served ${captures.length}: ${captures
        .map(
          (capture) =>
            `${capture.path} ${String((capture.body as { model?: unknown })?.model)} -> ${capture.responseStatus}`,
        )
        .join("; ")}`;
    } catch (error) {
      return `harness captures unreadable: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  /** The child's own last words, which is where a restart or a block says so. */
  function describeChildTail(): string {
    const tail = [...instance.stderr.slice(-6), ...instance.stdout.slice(-6)].join("\n");
    return tail ? `child tail:\n${tail}` : "child said nothing";
  }

  async function turn(message: string, contains: string, runId: string): Promise<string> {
    return await waitForAssistantText({
      instance,
      sessionKey,
      message,
      idempotencyKey: runId,
      contains,
      deadlineMs: TURN_DEADLINE_MS,
      describeFailure: async () => `${await describeHarnessTraffic()}\n${describeChildTail()}`,
    });
  }

  it(
    "binds the harness to this instance's own port, not the shared default",
    { timeout: TEST_TIMEOUT_MS },
    async () => {
      expect(harness.port).not.toBe(TEST_HARNESS_DEFAULT_PORT);
      expect(instance.env.PLAYER_ONE_TEST_HARNESS_PROVIDER).toBe("1");
      expect(instance.env.PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT).toBe(String(harness.port));
      // The control plane answering on that port is the provider being in this
      // child at all -- an env variable the boot ignored would leave it silent.
      await expect(harnessIsServing(harness.origin)).resolves.toBe(true);

      // And the provider really is in the catalogue this instance resolves
      // against: the patch RESOLVED the reference rather than merely storing the
      // string, so an unregistered provider would have been refused here rather
      // than at the first turn.
      const [provider, model] = HARNESS_RESPONSES_MODEL.split("/");
      expect(patched.resolved?.modelProvider).toBe(provider);
      expect(patched.resolved?.model).toBe(model);
    },
  );

  it(
    "answers a turn from the scripted step, and the provider is the one that served it",
    { timeout: TEST_TIMEOUT_MS },
    async () => {
      // Two steps, consumed one per provider request, so the second turn's reply
      // also proves the ordering rather than only the first.
      const first = `harness-step-one-${Date.now().toString(36)}`;
      const second = `harness-step-two-${Date.now().toString(36)}`;
      await putHarnessScenario({
        origin: harness.origin,
        key: sessionKey,
        steps: [
          { type: "text", text: first },
          { type: "text", text: second },
        ],
      });

      // Each wait returns only on a string no model could produce, so a pass is
      // the turn having genuinely run and the harness having genuinely served
      // it, not a wait that happened to return.
      await turn("First question for the host agent.", first, `harness-run-1-${Date.now()}`);
      await turn("Second question for the host agent.", second, `harness-run-2-${Date.now()}`);

      // The transcript says what the chat holds. The capture says a provider was
      // asked, on this instance's own port, for the model the agent was set to.
      const captures = await readHarnessRequests({ origin: harness.origin, key: sessionKey });
      expect(captures.length).toBeGreaterThanOrEqual(2);
      const models = captures.map((capture) => {
        const body = capture.body as { model?: unknown } | undefined;
        return typeof body?.model === "string" ? body.model : undefined;
      });
      expect(models).toContain(HARNESS_RESPONSES_MODEL.split("/")[1]);
    },
  );
});
