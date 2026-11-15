/**
 * The protocol-level model harness, on an instance of the two-instance fixture.
 *
 * A milestone-1 scenario needs a HOST agent to take a real turn: a peer sends a
 * message, the agent that runs here answers, and the answer goes back. Without a
 * model that is either a credential this repository must not hold or a
 * non-deterministic one. `player-one-test-harness` is the repo's own answer
 * (`dev-skills/test-harness-provider/SKILL.md`): an in-process provider, gated
 * by an environment variable, speaking three real wire protocols on loopback,
 * answering from an ordered scenario the test posts out of band.
 *
 * NOTHING HERE IS A NEW MECHANISM. The provider, its models, its scenario
 * grammar and its capture store are `src/agents/test-harness/`; the ids and the
 * URL builders are imported from its catalogue rather than spelled again. What
 * this module adds is the three lines that put it on a `test/a2a` instance: a
 * port of its own, the environment that turns it on, and the control calls
 * against that port.
 *
 * ## The port is the load-bearing part, and only for a PAIR
 *
 * The provider defaults to `127.0.0.1:19791`. Two instances that both take the
 * default share one server, so they share one scenario space and one capture
 * store: alpha's second turn consumes the step beta was scripted to get, and
 * every assertion after that is about the wrong instance. Nothing fails loudly
 * -- the steps are consumed in arrival order, so the test reads as flaky rather
 * than as wrong.
 *
 * `PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT` is what separates them, and it must be
 * resolved per instance. `reserveHarnessProvider` therefore reserves a port per
 * call, and the fixture's `env` callback form is how each instance is told its
 * own.
 *
 * ## It needs a full boot
 *
 * The provider registers into the model catalogue during boot and the agent has
 * to be provisioned to have a model set on it, so a minimal instance cannot show
 * a turn at all. `test/a2a/README.md` has the cost of a full boot.
 */

import net from "node:net";
import { TEST_HARNESS_PROVIDER_ID, testHarnessOrigin } from "../../src/agents/test-harness/catalog.js";
import type { TestHarnessCapture, TestHarnessStep } from "../../src/agents/test-harness/scenario.js";
import type { GatewayClient } from "../../src/gateway/client.js";
import type { PlayerOneInstance } from "./player-one-instance.js";

/**
 * The model to set on an agent that must answer from a scenario.
 *
 * Composed from the provider id rather than written out, and the OpenAI
 * Responses wire because that is the one the runtime's own agents take by
 * default. Harness model ids never move, so pinning one here does not break the
 * way pinning a curated id would (`dev-skills/router-testing`).
 */
export const HARNESS_RESPONSES_MODEL = `${TEST_HARNESS_PROVIDER_ID}/responses-128k`;

/**
 * Route an instance's chats with no model of their own to the harness, as its operator would.
 *
 * The harness is never used by itself (`src/canon/fixture-providers.ts`): it has no account for the rule to read, so
 * it is kept out of automatic use for every kind, and neither the implicit default nor a default chain that names it
 * reaches it. The operator turns its model on (`routing.model.setSwitch`, the switch the kind's page writes) and names
 * it as the default, so a chat the RUNTIME makes or opens (a hosted chat's opening turn, a member's share chat) answers
 * from the harness. A chat or an agent that sets its own model is untouched.
 */
export async function routeDefaultToHarness(instance: PlayerOneInstance): Promise<void> {
  await instance.rpc("routing.model.setSwitch", { kind: "chat", modelKey: HARNESS_RESPONSES_MODEL, switch: "always" });
  const current = await instance.rpc<{ table?: Record<string, unknown> }>("routing.get", {});
  await instance.rpc("routing.set", {
    table: { ...current.table, default: { models: [HARNESS_RESPONSES_MODEL] } },
  });
}

export type HarnessProvider = {
  port: number;
  /** `http://127.0.0.1:<port>`, from the catalogue's own builder. */
  origin: string;
  /** Spread into the fixture's `env`; the provider reads both on boot. */
  env: Record<string, string>;
};

/**
 * Harness ports come from below the kernel's ephemeral range (32768 and up on
 * Linux), and below the 30000 where `src/test-utils/ports.ts` starts its blocks.
 *
 * The child binds its harness port only when its model registry first loads,
 * well into boot. A port taken with `listen(0)` and released is back in the
 * ephemeral pool by then: in battery 40581617702 a flowdown local bridge, which
 * listens on port 0, got it first, so the journey's scenario PUT reached the
 * bridge and was refused with its 405. Nothing that asks the kernel for a port
 * is handed one from this range.
 */
const HARNESS_PORT_FLOOR = 20_000;
const HARNESS_PORT_SPAN = 10_000;
/** Handed out in this process, so concurrent reservations never share one. */
const reservedHarnessPorts = new Set<number>();

async function canBind(port: number): Promise<boolean> {
  return await new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

async function reserveHarnessPort(): Promise<number> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const port = HARNESS_PORT_FLOOR + Math.floor(Math.random() * HARNESS_PORT_SPAN);
    if (reservedHarnessPorts.has(port)) {
      continue;
    }
    reservedHarnessPorts.add(port);
    // eslint-disable-next-line no-await-in-loop
    if (await canBind(port)) {
      return port;
    }
  }
  throw new Error(`no free harness port in ${HARNESS_PORT_FLOOR}-${HARNESS_PORT_FLOOR + HARNESS_PORT_SPAN - 1}`);
}

/**
 * Reserve a port for ONE instance's harness and build the environment for it.
 *
 * Call it once per instance, never once per pair. The port is outside the range
 * the fixture's `getFreePort` draws gateway ports from (10000-19999), so the two never collide.
 */
export async function reserveHarnessProvider(): Promise<HarnessProvider> {
  const port = await reserveHarnessPort();
  return {
    port,
    origin: testHarnessOrigin(port),
    env: {
      PLAYER_ONE_TEST_HARNESS_PROVIDER: "1",
      PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT: String(port),
    },
  };
}

async function control(url: string, init: RequestInit, what: string): Promise<Response> {
  const response = await fetch(url, init);
  if (!response.ok) {
    // The body carries the provider's own refusal, and a bare status sends the
    // reader into the gateway's log for something the control plane already said.
    throw new Error(`${what} failed: ${response.status} ${await response.text()}`);
  }
  return response;
}

/**
 * Script one key's replies, in order.
 *
 * One provider request consumes one step, so a tool call and the turn that
 * follows it are two steps, not one. The key is the session key or the run id;
 * the embedded runner puts both on every harness request as headers, so nothing
 * about the fixture reaches the transcript.
 */
export async function putHarnessScenario(params: {
  origin: string;
  key: string;
  steps: TestHarnessStep[];
}): Promise<void> {
  await control(
    `${params.origin}/control/scenarios/${encodeURIComponent(params.key)}`,
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ steps: params.steps }),
    },
    `PUT scenario ${params.key}`,
  );
}

/**
 * What the provider was actually asked for, under one key.
 *
 * The answer to "did a model serve this turn, and which one" -- which the
 * transcript alone cannot give, because a turn that died before it reached a
 * provider settles much like one that ran.
 */
export async function readHarnessRequests(params: { origin: string; key: string }): Promise<TestHarnessCapture[]> {
  const response = await control(
    `${params.origin}/control/requests/${encodeURIComponent(params.key)}`,
    { method: "GET" },
    `GET requests ${params.key}`,
  );
  const body = (await response.json()) as { requests?: TestHarnessCapture[] };
  return body.requests ?? [];
}

/** Drop one key's scenario, cooldown and captures. */
export async function clearHarnessState(params: { origin: string; key: string }): Promise<void> {
  await control(
    `${params.origin}/control/state/${encodeURIComponent(params.key)}`,
    { method: "DELETE" },
    `DELETE state ${params.key}`,
  );
}

/** Is the harness on this origin answering at all? */
export async function harnessIsServing(origin: string): Promise<boolean> {
  try {
    const response = await fetch(`${origin}/control/requests/all`, { method: "GET" });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Wait until a full-boot instance can actually serve a turn.
 *
 * READY IS NOT IDLE, and on a full boot the gap is minutes. `/healthz` answers
 * and agents provision long before the boot's CPU-bound steps are done, and
 * `skills-sync` is fire-and-forget (`gateway/player-one-boot.ts:219`): measured on
 * this box at **223 s of event loop blocked, 96% CPU**, with the gateway's own
 * profiler reporting `boot steps open: skills-sync, skills:sync-files`.
 *
 * A turn sent into that window does not fail -- it QUEUES, behind a blocked
 * loop, and the websocket dies of its own ping timeout first. The test then
 * reads `gateway closed (1006)` and a model that was never asked, which looks
 * exactly like a hung provider and is nothing of the kind. It cost two full
 * runs here before the child's own log was read.
 *
 * The probe is `/healthz` over plain HTTP, because it shares the one event
 * loop: during a block it does not answer at all, and answering PROMPTLY,
 * repeatedly, is the only honest evidence the loop is free. A single fast reply
 * is not enough, since the block comes in bursts.
 *
 * Connect any long-lived client AFTER this, not before: one opened earlier is
 * already dead by the time the loop comes back.
 *
 * NECESSARY AND NOT SUFFICIENT. The sync runs in waves, so a later one can land
 * in the middle of a turn and kill the socket again; this only gets the first
 * request through. Anything that waits on a turn does it through
 * `waitForAssistantText`, which survives the socket rather than hoping it holds.
 */
export async function waitForResponsiveInstance(
  instance: PlayerOneInstance,
  options?: { deadlineMs?: number; probeTimeoutMs?: number; consecutive?: number; gapMs?: number },
): Promise<void> {
  const deadlineMs = options?.deadlineMs ?? 600_000;
  const probeTimeoutMs = options?.probeTimeoutMs ?? 2_000;
  const consecutive = options?.consecutive ?? 3;
  const gapMs = options?.gapMs ?? 1_000;
  const until = Date.now() + deadlineMs;
  let streak = 0;
  let lastFailure = "never probed";

  while (Date.now() < until) {
    const startedAt = Date.now();
    try {
      const response = await fetch(`${instance.httpUrl}/healthz`, {
        signal: AbortSignal.timeout(probeTimeoutMs),
      });
      const elapsed = Date.now() - startedAt;
      if (response.ok && elapsed <= probeTimeoutMs) {
        streak += 1;
        if (streak >= consecutive) {
          return;
        }
      } else {
        streak = 0;
        lastFailure = `status ${response.status} in ${elapsed}ms`;
      }
    } catch (error) {
      // Three states, never two: served, served slowly, could not be read. A
      // failed probe resets the streak and SAYS SO, so a deadline reached in
      // silence cannot be mistaken for a slow but healthy boot.
      streak = 0;
      lastFailure = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, gapMs));
  }
  throw new Error(
    `instance "${instance.name}" never answered ${consecutive} consecutive /healthz probes under ${probeTimeoutMs}ms within ${deadlineMs}ms; last: ${lastFailure}`,
  );
}

/**
 * Send a message and wait for the agent's answer, across a gateway that may stop
 * answering for minutes at a time.
 *
 * WHY NOT `agent.wait`. It is the right call and it cannot be used here: a full
 * boot's skills-sync blocks the event loop in waves (see
 * `waitForResponsiveInstance`), the websocket dies of its own ping timeout
 * while the request is outstanding, and the run then completes unobserved. That
 * is not a hypothesis -- the gateway logged `agent.wait 228324ms` answering
 * successfully to a client that had gone, twice.
 *
 * So this polls the TRANSCRIPT, which is durable, and treats a dead socket as an
 * ordinary retry rather than as an outcome. A fresh client is taken only after a
 * failure, so a healthy instance is polled over one connection.
 *
 * THE PASS IS STILL NOT A SLEEP. `contains` is a string the caller scripted into
 * the harness scenario and no model could produce, so the text cannot appear
 * unless the turn genuinely ran and the harness genuinely served it. That is a
 * stronger claim than a `waitExpired: false`, which only says a wait returned.
 */
export async function waitForAssistantText(params: {
  instance: PlayerOneInstance;
  sessionKey: string;
  message: string;
  idempotencyKey: string;
  contains: string;
  deadlineMs?: number;
  pollMs?: number;
  /** Named in the failure, so a timeout says what the model was asked. */
  describeFailure?: () => Promise<string>;
}): Promise<string> {
  const deadlineMs = params.deadlineMs ?? 600_000;
  const pollMs = params.pollMs ?? 3_000;
  const until = Date.now() + deadlineMs;
  let client: GatewayClient | undefined;
  let lastFailure = "no request has been made yet";

  const call = async <T>(method: string, args: Record<string, unknown>): Promise<T> => {
    client ??= await params.instance.connect(`harness-${method}`);
    try {
      return await client.request<T>(method, args, { timeoutMs: 20_000 });
    } catch (error) {
      // The socket is the thing that failed, not the instance. Drop it so the
      // next attempt takes a new one.
      client = undefined;
      throw error;
    }
  };

  let sent = false;
  while (Date.now() < until) {
    try {
      if (!sent) {
        const ack = await call<{ status?: string }>("chat.send", {
          sessionKey: params.sessionKey,
          message: params.message,
          idempotencyKey: params.idempotencyKey,
        });
        if (ack?.status !== "started") {
          throw new Error(`chat.send answered ${String(ack?.status)}`);
        }
        // The idempotency key makes a resend a duplicate rather than a second
        // turn, but there is no reason to resend once one was accepted.
        sent = true;
      }
      const history = await call<{ messages?: unknown[] }>("chat.history", {
        sessionKey: params.sessionKey,
        limit: 50,
      });
      const found = findAssistantTextContaining(history?.messages ?? [], params.contains);
      if (found) {
        return found;
      }
      lastFailure = "the agent has not answered yet";
    } catch (error) {
      lastFailure = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  const detail = params.describeFailure ? `\n${await params.describeFailure()}` : "";
  throw new Error(
    `no assistant row containing "${params.contains}" in ${params.sessionKey} within ${deadlineMs}ms; last: ${lastFailure}${detail}`,
  );
}

function findAssistantTextContaining(messages: unknown[], contains: string): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const entry = messages[index] as { role?: unknown; content?: unknown } | undefined;
    if (entry?.role !== "assistant") {
      continue;
    }
    const parts = Array.isArray(entry.content) ? entry.content : [];
    const text = parts
      .filter((part): part is { type: string; text: string } => {
        const candidate = part as { type?: unknown; text?: unknown };
        return candidate?.type === "text" && typeof candidate.text === "string";
      })
      .map((part) => part.text)
      .join("");
    if (text.includes(contains)) {
      return text;
    }
  }
  return undefined;
}
